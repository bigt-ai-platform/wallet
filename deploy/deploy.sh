#!/usr/bin/env bash
# deploy/deploy.sh — release train: bump the patch tag → build+push the shared
# wallet-web, wallet-p2p-engine and wallet-asset-issuer images (deploy/tag.sh) →
# deploy every region (deploy/region.sh deploy <r>) pinned to the exact vX.Y.Z
# image, the shared p2p engine and the shared asset issuer, so each VM pulls
# what was just built. Analog ../dai/deploy/deploy.sh.
#
#   ./deploy/deploy.sh                # bump patch of the latest vX.Y.Z tag
#   ./deploy/deploy.sh 0.3.1          # explicit version
#   ./deploy/deploy.sh --commit       # commit the dirty tree first
#   ./deploy/deploy.sh --yes          # accepted, no-op (there is no prompt)
#   ./deploy/deploy.sh --dry-run      # print the plan, do nothing
#   ./deploy/deploy.sh --deploy-only  # no tag/build — deploy existing :latest
#
# Env passthrough to tag.sh/region.sh: IMAGE (or APP_IMAGE), DOCKER_USER,
# DOCKER_PAT. To restrict the fleet:
#   DEPLOY_REGIONS="europa asia" ./deploy/deploy.sh
#
# After a region deploys green, its superseded wallet-web / wallet-p2p-engine /
# wallet-asset-issuer image tags are pruned (region.sh prune) — only the tag the
# running container uses is kept, and only the wallet repos are touched (these
# VMs are shared with dai/minio/router). Unused-image accumulation otherwise
# fills a VM's root.
#
# The release train is MAINNET only: deploy.sh (and tag.sh) run
# deploy/network.sh's assert_mainnet_default before tagging/building and abort
# if the checked-in source no longer pins the mainnet defaults.
#
# Requires: docker (tag.sh builds/pushes), git, SSH access to each region VM
# (region.sh) and, if the registry image is private, a prior `docker login`.
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SCRIPT_DIR="$ROOT/deploy"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/region.conf"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/network.sh"
ALL_REGIONS=("${REGIONS[@]}")

COMMIT=0; DRY=0; DEPLOY_ONLY=0; VERSION=""
for a in "$@"; do
  case "$a" in
    --commit)    COMMIT=1 ;;
    --yes|-y)    ;; # no-op — release runs without a confirmation prompt
    --dry-run)   DRY=1 ;;
    --deploy-only) DEPLOY_ONLY=1 ;;
    v[0-9]* | [0-9]*) VERSION="${a#v}" ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo -e "${RED}unknown arg: $a${NC}"; exit 1 ;;
  esac
done

if [ "$DEPLOY_ONLY" = 1 ]; then
  VERSION="${VERSION:-latest}"
  # A deploy-only run must never silently ship whatever `:latest` happens to be
  # on a registry. It uses the manifest from a real build of this exact commit,
  # and region.sh then verifies every pulled/loaded image against its digest.
  MANIFEST="$SCRIPT_DIR/.image/release-manifest.json"
  if [ ! -f "$MANIFEST" ]; then
    echo -e "${RED}--deploy-only requires $MANIFEST from a reviewed clean build — refusing to select :latest blindly${NC}" >&2
    exit 1
  fi
  SOURCE_COMMIT="$(git rev-parse HEAD)"
  node -e '
const j = require(process.argv[1]);
const commit = process.argv[2];
if (j.sourceCommit !== commit) {
  console.error(`release manifest names ${j.sourceCommit}, HEAD is ${commit}`);
  process.exit(1);
}
if (j.sourceDirty !== false) {
  console.error("release manifest has no clean-build provenance (sourceDirty is not false)");
  process.exit(1);
}
if (!j.images?.web?.id || !j.images?.p2p?.id || !j.images?.issuer?.id) {
  console.error("release manifest does not pin all three image digests");
  process.exit(1);
}
' "$MANIFEST" "$SOURCE_COMMIT" \
    || { echo -e "${RED}release manifest is not a clean build of HEAD — refusing to deploy${NC}" >&2; exit 1; }
  export RELEASE_MANIFEST="$MANIFEST"
else
  if [ -z "$VERSION" ]; then
    CUR="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' | sed 's/^v//' | sort -V | tail -1 || true)"
    if [ -z "$CUR" ]; then
      CUR="$(node -p "require('./expo-app/package.json').version" 2>/dev/null || echo 0.0.0)"
    fi
    VERSION="$(echo "$CUR" | awk -F. '{printf "%d.%d.%d", $1, $2, $3+1}')"
  fi
  # Reject a version that already exists — locally OR on origin. The local
  # check alone lets a stale clone (missing origin's newer tags) pick an
  # already-published version, which then fails at tag push / OTA publish.
  if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null \
     || git ls-remote --exit-code --tags origin "refs/tags/v$VERSION" >/dev/null 2>&1; then
    echo -e "${RED}tag v$VERSION already exists (local or origin) — pass a higher version${NC}"; exit 1
  fi
fi

# Single shared image (analog dai IMAGE=dai-app). APP_IMAGE env is honoured
# as an alias so `APP_IMAGE=... ./deploy/deploy.sh` also works. Any :tag suffix
# (region.conf defaults APP_IMAGE to :latest) is stripped — the release train
# always pins :vX.Y.Z / :latest itself.
IMAGE="${IMAGE:-${APP_IMAGE:-ghcr.io/bigt-ai-platform/wallet-web}}"
if [[ "${IMAGE##*/}" == *:* ]]; then IMAGE="${IMAGE%:*}"; fi
[ "$DEPLOY_ONLY" = 1 ] && TAGGED="$IMAGE:latest" || TAGGED="$IMAGE:v$VERSION"

# Same model for the P2P settlement engine image (region.conf P2P_IMAGE — the
# /p2p/* upstream each region VM runs; deploy/tag.sh builds+publishes it).
P2P_IMAGE_BASE="${P2P_IMAGE:-ghcr.io/bigt-ai-platform/wallet-p2p-engine}"
if [[ "${P2P_IMAGE_BASE##*/}" == *:* ]]; then P2P_IMAGE_BASE="${P2P_IMAGE_BASE%:*}"; fi
[ "$DEPLOY_ONLY" = 1 ] && P2P_TAGGED="$P2P_IMAGE_BASE:latest" || P2P_TAGGED="$P2P_IMAGE_BASE:v$VERSION"

# And for the asset issuer image (region.conf ASSET_ISSUER_IMAGE — the one
# shared services/asset-issuer stack, deploy/compose.asset-issuer.yml).
ASSET_ISSUER_IMAGE_BASE="${ASSET_ISSUER_IMAGE:-ghcr.io/bigt-ai-platform/wallet-asset-issuer}"
if [[ "${ASSET_ISSUER_IMAGE_BASE##*/}" == *:* ]]; then ASSET_ISSUER_IMAGE_BASE="${ASSET_ISSUER_IMAGE_BASE%:*}"; fi
[ "$DEPLOY_ONLY" = 1 ] && ISSUER_TAGGED="$ASSET_ISSUER_IMAGE_BASE:latest" || ISSUER_TAGGED="$ASSET_ISSUER_IMAGE_BASE:v$VERSION"

if [ -z "${DEPLOY_REGIONS:-}" ]; then
  DEPLOY_REGIONS_ARR=("${ALL_REGIONS[@]}")
else
  read -r -a DEPLOY_REGIONS_ARR <<< "$DEPLOY_REGIONS"
  for r in "${DEPLOY_REGIONS_ARR[@]}"; do
    valid=0; for x in "${ALL_REGIONS[@]}"; do [ "$x" = "$r" ] && valid=1; done
    [ "$valid" = 1 ] || { echo -e "${RED}invalid region '$r'. Valid: ${ALL_REGIONS[*]}${NC}"; exit 1; }
  done
fi

echo -e "${GREEN}=== wallet-web release ${VERSION:+v$VERSION} → $TAGGED${NC}"
echo "    regions: ${DEPLOY_REGIONS_ARR[*]}"
echo "    apex: ${APEX_DOMAIN:-wallet.bigt.ai} (via ${APEX_REGION:-europa})"
echo "    p2p engine: $P2P_TAGGED (on $P2P_REGION)"
echo "    asset issuer: $ISSUER_TAGGED (on $ASSET_ISSUER_REGION)"
echo "    build+push: $([ "$DEPLOY_ONLY" = 1 ] && echo 'no (deploy-only)' || echo 'yes (deploy/tag.sh)')"

if [ "$DRY" = 1 ]; then
  echo -e "${YELLOW}[dry-run] nothing executed${NC}"
  exit 0
fi

# 1. tag + build + push the shared image (creates git tag vX.Y.Z, pushes :v + :latest)
# NOTE: deploy/tag.sh builds the expo export + nginx image and pushes $APP_IMAGE
# but does not manage git tags itself (unlike dai's ./tag.sh), so deploy.sh owns
# the git tag here.
if [ "$DEPLOY_ONLY" != 1 ]; then
  echo -e "\n${GREEN}--- network guard: source must pin mainnet defaults ---${NC}"
  assert_mainnet_default

  if [ -n "$(git status --porcelain)" ]; then
    if [ "$COMMIT" = 1 ]; then
      echo "committing working tree…"
      git add -A && git commit -q -m "release $VERSION"
    else
      # The image/tag below is built from the working tree, while `git tag`
      # points at HEAD: continuing would publish an artifact that no commit
      # identifies (and testing HEAD would not test what ships).
      echo -e "${RED}dirty tree — commit it or rerun with --commit; refusing to tag HEAD for uncommitted code${NC}" >&2
      exit 1
    fi
  fi
  # Belt and braces: the tag must point at the exact tree the build reads.
  [ -z "$(git status --porcelain)" ] || {
    echo -e "${RED}working tree still dirty after the release commit — refusing to tag${NC}" >&2
    exit 1
  }
  echo -e "\n${GREEN}--- git tag v$VERSION ---${NC}"
  git tag -a "v$VERSION" -m "wallet-web $VERSION"

  echo -e "\n${GREEN}--- deploy/tag.sh $VERSION ($TAGGED / $P2P_TAGGED / $ISSUER_TAGGED) ---${NC}"
  APP_IMAGE="$TAGGED" P2P_IMAGE="$P2P_TAGGED" ASSET_ISSUER_IMAGE="$ISSUER_TAGGED" ./deploy/tag.sh "$VERSION"

  # The images must be the ones this commit produced. tag.sh writes the source
  # commit and exact image IDs; region.sh verifies each host resolves to them.
  MANIFEST="$SCRIPT_DIR/.image/release-manifest.json"
  [ -f "$MANIFEST" ] || {
    echo -e "${RED}release manifest missing: $MANIFEST — refusing to deploy unverified images${NC}" >&2
    exit 1
  }
  SOURCE_COMMIT="$(git rev-parse HEAD)"
  node -e '
const j = require(process.argv[1]);
const commit = process.argv[2];
if (j.sourceCommit !== commit) {
  console.error(`release manifest names ${j.sourceCommit}, HEAD is ${commit}`);
  process.exit(1);
}
if (j.sourceDirty !== false) {
  console.error("release manifest has no clean-build provenance (sourceDirty is not false)");
  process.exit(1);
}
' "$MANIFEST" "$SOURCE_COMMIT" \
    || { echo -e "${RED}release manifest does not match HEAD — refusing to deploy${NC}" >&2; exit 1; }
  export RELEASE_MANIFEST="$MANIFEST"

  # tag.sh pushes $TAGGED (:v); also refresh :latest so fresh checkouts and the
  # region.conf default stay on the newest release (analog dai tag.sh).
  echo -e "\n${GREEN}--- push $IMAGE:latest ---${NC}"
  docker tag "$TAGGED" "$IMAGE:latest"
  docker push "$IMAGE:latest"
  echo -e "\n${GREEN}--- push $P2P_IMAGE_BASE:latest ---${NC}"
  docker tag "$P2P_TAGGED" "$P2P_IMAGE_BASE:latest"
  docker push "$P2P_IMAGE_BASE:latest"
  echo -e "\n${GREEN}--- push $ASSET_ISSUER_IMAGE_BASE:latest ---${NC}"
  docker tag "$ISSUER_TAGGED" "$ASSET_ISSUER_IMAGE_BASE:latest"
  docker push "$ASSET_ISSUER_IMAGE_BASE:latest"

  echo -e "\n${GREEN}--- git push tag v$VERSION ---${NC}"
  git push origin "v$VERSION"
fi

# 2. deploy every region pinned to this image (apex region first if in the set)
ordered=()
for x in "${APEX_REGION:-}" "${DEPLOY_REGIONS_ARR[@]}"; do
  for r in "${DEPLOY_REGIONS_ARR[@]}"; do
    [ "$x" = "$r" ] || continue
    skip=0; for y in "${ordered[@]}"; do [ "$y" = "$r" ] && skip=1; done
    [ "$skip" = 0 ] && ordered+=("$r")
  done
done

# 2a. The ONE shared P2P settlement engine (region.conf P2P_REGION): one
#     SETTLEMENT_ENGINE_KEY + one store for every user, and every region's
#     /p2p/* proxies to it — so it must be live before any region's bundle that
#     calls it. Deployed once, regardless of which web regions are in this run.
if [ -f "$SCRIPT_DIR/env/.env.p2p.$P2P_REGION" ]; then
  echo -e "\n${GREEN}=== p2p engine → $P2P_REGION (shared by all regions) ===${NC}"
  P2P_IMAGE="$P2P_TAGGED" ./deploy/region.sh p2p "$P2P_REGION"
  # Reclaim disk once the engine is healthy: superseded wallet-p2p-engine tags
  # otherwise accumulate on this one shared node release after release.
  APP_IMAGE="$TAGGED" P2P_IMAGE="$P2P_TAGGED" ASSET_ISSUER_IMAGE="$ISSUER_TAGGED" ./deploy/region.sh prune "$P2P_REGION" || true
else
  echo -e "${YELLOW}skip shared p2p engine ($P2P_REGION): $SCRIPT_DIR/env/.env.p2p.$P2P_REGION missing (create it, then ./deploy/region.sh p2p $P2P_REGION)${NC}"
fi

# 2b. The ONE shared asset issuer (region.conf ASSET_ISSUER_REGION): one
#     DEPOSIT_XPUB + one reserve ledger for every user, and every region's
#     /issuer/* proxies to it (region.sh config_caddy) — so it is updated in the
#     same release, before the web regions, exactly like the engine. It owns its
#     own Postgres; region.sh re-applies the idempotent schema before starting
#     the new image. Skipped (with a warning) when the secrets file is absent,
#     so a P2P-only or web-only fleet still releases.
if [ -f "$SCRIPT_DIR/env/.env.issuer.$ASSET_ISSUER_REGION" ]; then
  echo -e "\n${GREEN}=== asset issuer → $ASSET_ISSUER_REGION (shared by all regions) ===${NC}"
  ASSET_ISSUER_IMAGE="$ISSUER_TAGGED" ./deploy/region.sh issuer "$ASSET_ISSUER_REGION"
  # Superseded issuer tags: this stack's image is ~200 MB, same disk argument.
  APP_IMAGE="$TAGGED" P2P_IMAGE="$P2P_TAGGED" ASSET_ISSUER_IMAGE="$ISSUER_TAGGED" ./deploy/region.sh prune "$ASSET_ISSUER_REGION" || true
else
  echo -e "${YELLOW}skip asset issuer ($ASSET_ISSUER_REGION): $SCRIPT_DIR/env/.env.issuer.$ASSET_ISSUER_REGION missing (cp deploy/env.issuer.example, fill it, then ./deploy/region.sh issuer $ASSET_ISSUER_REGION)${NC}"
fi

for r in "${ordered[@]}"; do
  echo -e "\n${GREEN}=== deploy → $r ($TAGGED) ===${NC}"
  # region.sh resolves the per-user working dir (/srv/wallet for root,
  # /home/<user>/wallet for ubuntu) from REMOTE_REPO being empty.
  APP_IMAGE="$TAGGED" ./deploy/region.sh deploy "$r"
  # Deploy only once the region is green (deploy_region exits non-zero on a
  # failed health check), then drop the superseded wallet-web tags it left
  # behind — keeping the tag the new container runs. Scoped to the wallet repos:
  # these VMs are shared with dai/minio/router, so no fleet-wide image prune.
  APP_IMAGE="$TAGGED" P2P_IMAGE="$P2P_TAGGED" ASSET_ISSUER_IMAGE="$ISSUER_TAGGED" ./deploy/region.sh prune "$r" || true
done

echo -e "\n${GREEN}=== release v${VERSION} deployed to ${ordered[*]} ===${NC}"
echo -e "${YELLOW}verify with: ./deploy/region.sh health ${APEX_REGION:-europa} (then https://${APEX_DOMAIN:-wallet.bigt.ai}/)${NC}"
