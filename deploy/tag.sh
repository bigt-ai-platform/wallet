#!/bin/bash
# deploy/tag.sh — build the wallet web + service images on the HOST and publish.
#
# The prod bundle is a static expo export. Building it needs the node toolchain
# (node + yarn + the workspace deps), which only lives on a dev/CI host — never
# on the region VMs. This script:
#
#   1. runs `expo export` for web into <repo-root>/web-build (host compile),
#   2. bakes it into an nginx image via deploy/Dockerfile.app,
#   3. builds the two service images (deploy/Dockerfile.p2p-engine,
#      deploy/Dockerfile.asset-issuer),
#   4. either pushes to registry images ($APP_IMAGE / $P2P_IMAGE /
#      $ASSET_ISSUER_IMAGE) or saves docker tars that deploy/region.sh loads
#      onto the VM (no registry needed).
#
#   ./deploy/tag.sh                  # build wallet-web:latest, save to deploy/.image/
#   ./deploy/tag.sh 1.2.0            # also tag wallet-web:v1.2.0
#   APP_IMAGE=ghcr.io/you/wallet-web:latest ./deploy/tag.sh   # push to registry
#
# The release train is MAINNET only: before the export, deploy/network.sh
# (assert_mainnet_default) verifies expo-app/sources still pins the mainnet
# defaults and aborts otherwise, so a testnet-flipped tree can never be baked
# into the image.
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
cd "$ROOT"

SOURCE_COMMIT="$(git rev-parse HEAD)"
SOURCE_DIRTY=0
if [ -n "$(git status --porcelain)" ]; then
  SOURCE_DIRTY=1
fi
if [ "$SOURCE_DIRTY" = 1 ] && [ "${ALLOW_DIRTY_RELEASE:-0}" != "1" ]; then
  echo -e "${RED}refusing to build release images from a dirty tree — commit it or set ALLOW_DIRTY_RELEASE=1 for a local-only build${NC}" >&2
  exit 1
fi
# A dirty build may only ever produce local docker-save tars. Publishing it
# under a release tag would attribute bytes to a commit that does not contain
# them (a later clean checkout could then pass the manifest check).
if [ "$SOURCE_DIRTY" = 1 ] && { [ -n "${APP_IMAGE:-}" ] || [ -n "${P2P_IMAGE:-}" ] || [ -n "${ASSET_ISSUER_IMAGE:-}" ]; }; then
  echo -e "${RED}refusing to push images built from a dirty tree — commit the tree first${NC}" >&2
  exit 1
fi

# shellcheck disable=SC1091
source "$SCRIPT_DIR/network.sh"

VERSION="${1:-}"
# Bake the release version into the web bundle (shown in Settings/About).
export EXPO_PUBLIC_APP_VERSION="${VERSION:-$(node -p "require('./expo-app/package.json').version" 2>/dev/null || echo 0.0.0)}"
# A production export must never inherit a test harness switch from the caller's
# shell: E2E_AUTOCONFIRM bypasses the transaction approval boundary.
export EXPO_PUBLIC_E2E_AUTOCONFIRM=0
export EXPO_PUBLIC_E2E_ALLOW_TESTNET=0
# The P2P engine is same-origin behind this vhost's /p2p/* proxy (region.sh), so
# the bundle bakes the RELATIVE path — same model as /l0, /l1. p2pConfigured()
# only checks non-empty (services/p2p.ts); the SPA route /p2p is served by
# nginx while /p2p/<api> goes to the engine. e2e overrides this with its local
# engine URL (e2e/e2etest.sh), so the export there is unaffected.
export EXPO_PUBLIC_P2P_ENGINE_URL="${P2P_ENGINE_URL:-/p2p}"
# The USDT asset issuer is part of the release train (deploy.sh pins
# wallet-asset-issuer and deploy/region.sh wires its /issuer/* vhost), so the
# bundle must point at it. Same-origin relative path, exactly like /p2p and
# /l0: region.sh strips the prefix before the container, which serves
# /assets, /deposit-address and /deposits. Leaving it unset made a deployed
# issuer unreachable from the app (USDT markets and the deposit page silently
# disappeared). A deployment without the issuer still fails closed: every read
# 404s, so the wallet omits the issuer-backed market instead of inventing one.
export EXPO_PUBLIC_ISSUER_API_URL="${ISSUER_API_URL:-/issuer}"
# Trusted escrow keys baked into the bundle: without them the wallet trusts the
# engine's own /capabilities key, so a compromised engine host could swap it.
if [ -z "${P2P_ENGINE_PUBKEYS:-}" ]; then
  P2P_ENGINE_PUBKEYS="$(grep -h '^SETTLEMENT_ENGINE_PUBKEY=' "$SCRIPT_DIR"/env/.env.p2p.* 2>/dev/null \
    | cut -d= -f2- | tr -d '[:space:]"' | grep -v '^$' | sort -u | paste -sd, - || true)"
fi
if [ -z "$P2P_ENGINE_PUBKEYS" ] && [ "${ALLOW_UNPINNED_ENGINE:-0}" != "1" ]; then
  echo -e "${RED}no trusted engine pubkey: set P2P_ENGINE_PUBKEYS or provide deploy/env/.env.p2p.<region> (ALLOW_UNPINNED_ENGINE=1 to override)${NC}"
  exit 1
fi
export EXPO_PUBLIC_P2P_ENGINE_PUBKEYS="$P2P_ENGINE_PUBKEYS"
IMAGE_BASE="${IMAGE_BASE:-wallet-web}"
APP_IMAGE="${APP_IMAGE:-}"
TAR_DIR="${SCRIPT_DIR}/.image"
TAR="${TAR_DIR}/wallet-web.latest.tar"

[ -f package.json ] || { echo -e "${RED}run from the wallet repo root${NC}"; exit 1; }

if ! command -v docker >/dev/null 2>&1; then echo -e "${RED}docker not found${NC}"; exit 1; fi

# 1. Host web export (Metro). expo-app/node_modules must be present AND the
#    workspace packages the app imports must be linked (a newly added package
#    under packages/* is not linked until an install runs) and compiled
#    (dist/ is gitignored). Bootstrap the workspace when either is missing.
if [ ! -d expo-app/node_modules ] || [ ! -e node_modules/mobile-control ]; then
  echo -e "${YELLOW}workspace deps not linked — running yarn install (workspace)…${NC}"
  yarn install --frozen-lockfile --ignore-engines
fi

echo -e "${GREEN}--- network guard: pin mainnet defaults ---${NC}"
assert_mainnet_default

# Every workspace package the app imports resolves to its compiled dist/
# (gitignored). Build ALL of them on every release: a stale dist silently bakes
# an old package into the bundle, and a missing export then only fails at
# runtime in the browser (the v1.0.91 wallet shipped `checkP2pFill is not a
# function` because p2p-protocol/dist predated the export while
# p2pOrderBook.ts re-exported it). Order is dependency-first.
for pkg in bigt-ai-ts chain-discovery did mobile-control p2p-protocol record-sig; do
  echo -e "${GREEN}--- build $pkg ---${NC}"
  ( cd "packages/$pkg" && yarn build )
done

echo -e "${GREEN}--- expo web export (host) ---${NC}"
rm -rf web-build
(
  cd expo-app
  # --clear: EXPO_PUBLIC_APP_VERSION is inlined by the babel transform, but
  # Metro's cache key ignores env values, so without it the bundle keeps the
  # APP_VERSION baked the first time (Settings/About showed 1.0.37 forever).
  npx expo export --platform web --output-dir ../web-build --clear
)
[ -f web-build/index.html ] || { echo -e "${RED}web-build/index.html missing — export failed${NC}"; exit 1; }

# 2. Image
TAGS=(-t "${IMAGE_BASE}:latest")
[ -n "$VERSION" ] && TAGS+=(-t "${IMAGE_BASE}:v${VERSION}")
echo -e "${GREEN}--- docker build ${IMAGE_BASE}:latest ---${NC}"
docker build -f deploy/Dockerfile.app "${TAGS[@]}" .

# 2b. P2P settlement engine image (the /p2p/* upstream). Host-built like the
#     web image; published the same way — registry push when P2P_IMAGE is set,
#     docker-save tar otherwise (deploy/region.sh p2p loads it onto the VM).
echo -e "${GREEN}--- docker build wallet-p2p-engine:latest ---${NC}"
docker build -f deploy/Dockerfile.p2p-engine -t wallet-p2p-engine:latest .
if [ -n "${P2P_IMAGE:-}" ]; then
  docker tag wallet-p2p-engine:latest "$P2P_IMAGE"
  docker push "$P2P_IMAGE"
  [ -n "$VERSION" ] && { docker tag wallet-p2p-engine:latest "${P2P_IMAGE%:*}:v${VERSION}"; docker push "${P2P_IMAGE%:*}:v${VERSION}"; } || true
else
  mkdir -p "$TAR_DIR"
  echo -e "${GREEN}--- docker save wallet-p2p-engine → $TAR_DIR (no registry) ---${NC}"
  docker save wallet-p2p-engine:latest -o "$TAR_DIR/wallet-p2p-engine.latest.tar"
fi

# 2c. Asset issuer image (services/asset-issuer) — the /issuer/* upstream.
#     Published like the engine: registry push when ASSET_ISSUER_IMAGE is set,
#     docker-save tar otherwise (deploy/region.sh issuer loads it onto the VM).
echo -e "${GREEN}--- docker build wallet-asset-issuer:latest ---${NC}"
docker build -f deploy/Dockerfile.asset-issuer -t wallet-asset-issuer:latest .
if [ -n "${ASSET_ISSUER_IMAGE:-}" ]; then
  docker tag wallet-asset-issuer:latest "$ASSET_ISSUER_IMAGE"
  docker push "$ASSET_ISSUER_IMAGE"
  [ -n "$VERSION" ] && { docker tag wallet-asset-issuer:latest "${ASSET_ISSUER_IMAGE%:*}:v${VERSION}"; docker push "${ASSET_ISSUER_IMAGE%:*}:v${VERSION}"; } || true
else
  mkdir -p "$TAR_DIR"
  echo -e "${GREEN}--- docker save wallet-asset-issuer → $TAR_DIR (no registry) ---${NC}"
  docker save wallet-asset-issuer:latest -o "$TAR_DIR/wallet-asset-issuer.latest.tar"
fi

# 3. Publish: registry push or docker-save tar
if [ -n "$APP_IMAGE" ]; then
  echo -e "${GREEN}--- docker push $APP_IMAGE ---${NC}"
  docker tag "${IMAGE_BASE}:latest" "$APP_IMAGE"
  docker push "$APP_IMAGE"
  [ -n "$VERSION" ] && { docker tag "${IMAGE_BASE}:v${VERSION}" "${APP_IMAGE%:*}:v${VERSION}" 2>/dev/null || true; }
else
  mkdir -p "$TAR_DIR"
  echo -e "${GREEN}--- docker save → $TAR (no registry) ---${NC}"
  docker save "${IMAGE_BASE}:latest" -o "$TAR"
  du -h "$TAR"
fi

# 3b. Write the release manifest: the source commit each image was built from
#     and the exact image IDs, so region.sh can refuse to run a tag that resolves
#     to different bytes (a stale tar, or a failed pull relabelled).
mkdir -p "$TAR_DIR"
WEB_ID="$(docker image inspect --format '{{.Id}}' "${IMAGE_BASE}:latest")"
P2P_ID="$(docker image inspect --format '{{.Id}}' wallet-p2p-engine:latest)"
ISSUER_ID="$(docker image inspect --format '{{.Id}}' wallet-asset-issuer:latest)"
node -e '
const fs = require("fs");
const [out, commit, version, dirty, web, p2p, issuer] = process.argv.slice(1);
fs.writeFileSync(out, JSON.stringify({
  sourceCommit: commit,
  version: version || "latest",
  sourceDirty: dirty === "1",
  builtAt: new Date().toISOString(),
  images: {
    web: { id: web },
    p2p: { id: p2p },
    issuer: { id: issuer },
  },
}, null, 2) + "\n");
' "$TAR_DIR/release-manifest.json" "$SOURCE_COMMIT" "$VERSION" "$SOURCE_DIRTY" "$WEB_ID" "$P2P_ID" "$ISSUER_ID" \
  || { echo -e "${RED}could not write release manifest${NC}" >&2; exit 1; }
echo -e "${GREEN}--- release manifest: $TAR_DIR/release-manifest.json ---${NC}"

# 4. Keep the local docker data root small. Every release adds a ~54 MB
#    wallet-web tag, a ~206 MB wallet-p2p-engine tag and a ~200 MB
#    wallet-asset-issuer tag per registry prefix; published versions live in the
#    registry, so the local copies are disposable. Drop every tag except
#    :latest (the one deploy/region.sh saves/loads). KEEP_LOCAL_VERSIONS=1
#    preserves them, PRUNE_DANGLING_IMAGES=1 also removes untagged leftovers.
if [ "${KEEP_LOCAL_VERSIONS:-0}" != "1" ]; then
  echo -e "${GREEN}--- prune local image tags (keep :latest + this version) ---${NC}"
  # deploy.sh retags :latest from the versioned image right after this script
  # returns, so pruning :v<version> here made it fail with "No such image"
  # (release v1.0.156 aborted exactly there). Keep both.
  KEEP_ARGS=(--keep "latest${VERSION:+,v${VERSION}}")
  [ "${PRUNE_DANGLING_IMAGES:-0}" = "1" ] && KEEP_ARGS+=(--prune)
  "$SCRIPT_DIR/docker-keep-latest.sh" ${KEEP_ARGS[@]+"${KEEP_ARGS[@]}"} "${IMAGE_BASE##*/}" wallet-p2p-engine wallet-asset-issuer
fi

echo -e "${GREEN}=== done. Deploy with: ./deploy/region.sh deploy prod ===${NC}"
