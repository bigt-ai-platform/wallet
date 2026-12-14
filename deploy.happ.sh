#!/bin/bash
# deploy.happ.sh — build, sign and publish the Bigt-Ai Wallet HarmonyOS HAP.
#
# Analog of deploy.apk.sh for the ArkWeb shell in ohos/. The signed HAP is
# written to out/ together with a HarmonyStore import manifest, then imported
# into the sibling HarmonyStore server/catalog (../harmonystore) unless
# --no-publish is given. HarmonyStore's import:app uploads the package to S3
# when its server/.env has S3 configured, otherwise it stores it locally under
# server/data/packages.
#
#   ./deploy.happ.sh                          # preview debug HAP + store import
#   ./deploy.happ.sh --release                # release-mode HAP + store import
#   ./deploy.happ.sh --env=production --release
#   ./deploy.happ.sh --skip-build             # reuse existing unsigned HAP
#   ./deploy.happ.sh --no-publish             # build/sign/verify/manifest only
#   ./deploy.happ.sh --harmonystore=../path   # different HarmonyStore checkout
#   ./deploy.happ.sh --install                # also hdc install + launch
#
# Env:
#   APP_ENV          channel baked into artifact/metadata (default preview)
#   BUILD_TYPE       debug|release (default debug)
#   APP_VERSION      override release version (must match a git tag vX.Y.Z)
#   APP_VERSION_CODE override versionCode (default semver → major*1e6+minor*1e3+patch)
#   OUT_DIR          local artifact dir (default ./out)
#   CLT              HarmonyOS command-line tools root
#                    (default ~/ohos-sdk/hmos26/command-line-tools)
#   HVIGORW          hvigor wrapper (default ~/.local/bin/hvigorw when working,
#                    else $CLT/bin/hvigorw)
#   HC               hdc binary (default ~/ohos-sdk/sdk/toolchains/hdc)
#   BUNDLE           HarmonyOS bundleName (default ai.bigt.wallet)
#   ABILITY          entry ability (default EntryAbility)
#   SIGN_DIR         local signing directory (default ~/wallet-sign)
#   KEYSTORE         .p12 keystore (default $SIGN_DIR/wallet-debug.p12)
#   KEY_ALIAS        key alias (default wallet)
#   KEY_PASSWORD     key password (default contents of $SIGN_DIR/pw.txt)
#   STORE_PASSWORD   keystore password (default $KEY_PASSWORD)
#   APP_CERT         AGC debug certificate (default $SIGN_DIR/wallet-debug.cer)
#   PROFILE          AGC debug provisioning profile (default $SIGN_DIR/debug.p7b)
#   HARMONYSTORE_DIR HarmonyStore checkout (default ../harmonystore)
#   HARMONYSTORE_APP_ID  catalog app id (default wallet)
#   HARMONYSTORE_NAME / _SUMMARY / _DESCRIPTION / _DEVELOPER / _CATEGORY
#                    catalog metadata overrides
#   CHANGELOG        release notes stored with the HarmonyStore version
#   MIN_API_LEVEL    minApiLevel in the store manifest (default 12)
#   FEATURED         true to feature the app in the store (default false)
#
# Release builds require a clean tree at the tag v$APP_VERSION unless
# ALLOW_DIRTY_HAP=1 is set; a dirty build is local-only and never published.
set -euo pipefail

# Builds and uploads must never stop for a keypress.
exec </dev/null

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

APP_ENV="${APP_ENV:-preview}"
BUILD_TYPE="${BUILD_TYPE:-debug}"
OUT_DIR="${OUT_DIR:-$ROOT/out}"
CLT="${CLT:-$HOME/ohos-sdk/hmos26/command-line-tools}"
HC="${HC:-$HOME/ohos-sdk/sdk/toolchains/hdc}"
OHOS_DIR="${OHOS_DIR:-$ROOT/ohos}"
BUNDLE="${BUNDLE:-ai.bigt.wallet}"
ABILITY="${ABILITY:-EntryAbility}"
SIGN_DIR="${SIGN_DIR:-$HOME/wallet-sign}"
HARMONYSTORE_DIR="${HARMONYSTORE_DIR:-$ROOT/../harmonystore}"
STORE_APP_ID="${HARMONYSTORE_APP_ID:-wallet}"

SKIP_BUILD=0
PUBLISH=1
INSTALL=0

for a in "$@"; do
  case "$a" in
    --release) BUILD_TYPE=release ;;
    --env=*) APP_ENV="${a#--env=}" ;;
    --skip-build) SKIP_BUILD=1 ;;
    --no-publish) PUBLISH=0 ;;
    --publish) PUBLISH=1 ;;
    --harmonystore=*) HARMONYSTORE_DIR="${a#--harmonystore=}" ;;
    --install) INSTALL=1 ;;
    --help|-h) sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d'; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 1 ;;
  esac
done

VERSION_MJS="$ROOT/webapp/scripts/version.mjs"
VERSION="${APP_VERSION:-$(node "$VERSION_MJS" name)}"
VERSION_CODE="${APP_VERSION_CODE:-$(node "$VERSION_MJS" code "$VERSION")}"
[ "${VERSION_CODE:-0}" -gt 0 ] || VERSION_CODE="$(git rev-list --count HEAD 2>/dev/null || echo 1)"
if [ -n "${APP_VERSION:-}" ] && ! git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null 2>&1; then
  echo "refusing: APP_VERSION=$VERSION has no matching tag v$VERSION" >&2
  echo "    tag it first:  git tag -a v$VERSION -m \"wallet $VERSION\" && git push origin v$VERSION" >&2
  exit 1
fi

SOURCE_COMMIT="$(git rev-parse HEAD)"
SOURCE_DIRTY=0
[ -n "$(git status --porcelain)" ] && SOURCE_DIRTY=1
LOCAL_ONLY=0
if [ "$BUILD_TYPE" = "release" ]; then
  TAG_REF="refs/tags/v$VERSION^{commit}"
  if ! TAG_COMMIT="$(git rev-parse -q --verify "$TAG_REF" 2>/dev/null)"; then
    echo "refusing a release HAP: v$VERSION is not a tag (HEAD is $SOURCE_COMMIT)" >&2
    exit 1
  fi
  if [ "$TAG_COMMIT" != "$SOURCE_COMMIT" ]; then
    echo "refusing a release HAP: tag v$VERSION points at $TAG_COMMIT, HEAD is $SOURCE_COMMIT" >&2
    echo "    build the tagged commit (git checkout v$VERSION) or tag HEAD first" >&2
    exit 1
  fi
  if [ "$SOURCE_DIRTY" -eq 1 ]; then
    if [ "${ALLOW_DIRTY_HAP:-0}" != "1" ]; then
      echo "refusing a release HAP from a dirty tree — commit it, or set ALLOW_DIRTY_HAP=1 for a LOCAL-ONLY build" >&2
      exit 1
    fi
    LOCAL_ONLY=1
    echo "WARNING: dirty tree accepted with ALLOW_DIRTY_HAP=1 — this build will not be published" >&2
  fi
fi

KEYSTORE="${KEYSTORE:-$SIGN_DIR/wallet-debug.p12}"
KEY_ALIAS="${KEY_ALIAS:-wallet}"
APP_CERT="${APP_CERT:-$SIGN_DIR/wallet-debug.cer}"
PROFILE="${PROFILE:-$SIGN_DIR/debug.p7b}"
if [ -z "${KEY_PASSWORD:-}" ] && [ -f "$SIGN_DIR/pw.txt" ]; then
  KEY_PASSWORD="$(tr -d '\r\n' < "$SIGN_DIR/pw.txt")"
fi
STORE_PASSWORD="${STORE_PASSWORD:-${KEY_PASSWORD:-}}"

for var in KEYSTORE KEY_ALIAS KEY_PASSWORD STORE_PASSWORD APP_CERT PROFILE; do
  [ -n "${!var:-}" ] || { echo "missing $var (see header or $SIGN_DIR)" >&2; exit 1; }
done
for file in "$KEYSTORE" "$APP_CERT" "$PROFILE"; do
  [ -f "$file" ] || { echo "not found: $file" >&2; exit 1; }
done
SIGN_TOOL="$CLT/sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar"
[ -f "$SIGN_TOOL" ] || { echo "missing hap-sign-tool: $SIGN_TOOL (set CLT)" >&2; exit 1; }

# Prefer an explicit HVIGORW, then the newer hvigor shim in ~/.local/bin (the
# CLT bundled with HarmonyOS 26.0.0 ships hvigor 6.26.4, which rejects the
# 26.0.1 SDK/compileSdkVersion this project uses), then the CLT wrapper.
HVIGORW="${HVIGORW:-}"
if [ -z "$HVIGORW" ]; then
  if [ -x "$HOME/.local/bin/hvigorw" ] && "$HOME/.local/bin/hvigorw" --version >/dev/null 2>&1; then
    HVIGORW="$HOME/.local/bin/hvigorw"
  elif [ -x "$CLT/bin/hvigorw" ]; then
    HVIGORW="$CLT/bin/hvigorw"
  else
    echo "missing hvigorw (set HVIGORW or CLT)" >&2
    exit 1
  fi
fi
[ -x "$HVIGORW" ] || { echo "hvigorw is not executable: $HVIGORW" >&2; exit 1; }

mkdir -p "$OUT_DIR"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wallet-happ.XXXXXX")"
APP_JSON="$OHOS_DIR/AppScope/app.json5"
APP_JSON_BACKUP="$TMP_DIR/app.json5"
cleanup() {
  if [ -f "$APP_JSON_BACKUP" ]; then
    cp -p "$APP_JSON_BACKUP" "$APP_JSON"
    rm -f "$APP_JSON_BACKUP"
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

restore_app_json() {
  if [ -f "$APP_JSON_BACKUP" ]; then
    cp -p "$APP_JSON_BACKUP" "$APP_JSON"
    rm -f "$APP_JSON_BACKUP"
  fi
}

if [ "$SKIP_BUILD" -eq 0 ]; then
  cp -p "$APP_JSON" "$APP_JSON_BACKUP"
  APP_VERSION_NAME="$VERSION" APP_VERSION_CODE="$VERSION_CODE" node - "$APP_JSON" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
let text = fs.readFileSync(file, 'utf8');
const name = process.env.APP_VERSION_NAME;
const code = Number(process.env.APP_VERSION_CODE);
if (!Number.isInteger(code) || code <= 0 || code > 2147483647) {
  throw new Error(`invalid versionCode: ${process.env.APP_VERSION_CODE}`);
}
if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(name)) {
  throw new Error(`invalid versionName: ${name}`);
}
text = text.replace(/("versionCode"\s*:\s*)\d+/, `$1${code}`);
text = text.replace(/("versionName"\s*:\s*")[^"]*(")/, `$1${name}$2`);
fs.writeFileSync(file, text);
NODE

  export DEVECO_SDK_HOME="$CLT/sdk" HOS_SDK_HOME="$CLT/sdk" OHOS_SDK_HOME="$CLT/sdk"
  export PATH="$CLT/bin:$CLT/tool/node/bin:$PATH"
  echo "Building $BUNDLE $VERSION ($VERSION_CODE), buildMode=$BUILD_TYPE…"
  ( cd "$OHOS_DIR" && "$HVIGORW" assembleHap --mode module -p product=default -p buildMode="$BUILD_TYPE" --no-daemon )
  restore_app_json
fi

UNSIGNED_HAP="$OHOS_DIR/entry/build/default/outputs/default/entry-default-unsigned.hap"
SIGNED_HAP="$OHOS_DIR/entry/build/default/outputs/default/entry-default-signed.hap"
[ -f "$UNSIGNED_HAP" ] || { echo "missing built artifact $UNSIGNED_HAP (run without --skip-build first)" >&2; exit 1; }

rm -f "$SIGNED_HAP"
java -jar "$SIGN_TOOL" sign-app -mode localSign \
  -keystoreFile "$KEYSTORE" -keyAlias "$KEY_ALIAS" \
  -keyPwd "$KEY_PASSWORD" -keystorePwd "$STORE_PASSWORD" \
  -appCertFile "$APP_CERT" -profileFile "$PROFILE" \
  -inFile "$UNSIGNED_HAP" -outFile "$SIGNED_HAP" -signAlg SHA256withECDSA

# Verify the signature and the embedded bundle/version before publishing.
java -jar "$SIGN_TOOL" verify-app -inFile "$SIGNED_HAP" \
  -outCertChain "$TMP_DIR/cert-chain.cer" -outProfile "$TMP_DIR/profile.p7b" >/dev/null
PACK_INFO="$(unzip -p "$SIGNED_HAP" pack.info)"
EMBEDDED="$(printf '%s' "$PACK_INFO" | node -e '
const fs = require("fs");
const pack = JSON.parse(fs.readFileSync(0, "utf8"));
const app = pack.summary && pack.summary.app;
if (!app) throw new Error("pack.info has no summary.app");
console.log(`${app.bundleName} ${app.version.code} ${app.version.name}`);
')"
[ "$EMBEDDED" = "$BUNDLE $VERSION_CODE $VERSION" ] || {
  echo "refusing: embedded HAP version '$EMBEDDED' != expected '$BUNDLE $VERSION_CODE $VERSION'" >&2
  exit 1
}

NAME="wallet-$APP_ENV-$BUILD_TYPE-$VERSION.hap"
OUT_HAP="$OUT_DIR/$NAME"
cp -f "$SIGNED_HAP" "$OUT_HAP"
SHA="$(sha256sum "$OUT_HAP" | awk '{print $1}')"
echo "$SHA  $OUT_HAP"

# Provenance record, analogous to out/apk-build.json for the Android APK.
SOURCE_COMMIT="$SOURCE_COMMIT" SOURCE_DIRTY="$SOURCE_DIRTY" VERSION="$VERSION" \
  VERSION_CODE="$VERSION_CODE" BUILD_TYPE="$BUILD_TYPE" APP_ENV="$APP_ENV" \
  BUNDLE="$BUNDLE" HAP="$NAME" SHA="$SHA" META="$OUT_DIR/hap-build.json" node -e '
const fs = require("fs");
const e = process.env;
fs.writeFileSync(e.META, JSON.stringify({
  sourceCommit: e.SOURCE_COMMIT,
  sourceDirty: e.SOURCE_DIRTY === "1",
  versionName: e.VERSION,
  versionCode: Number(e.VERSION_CODE),
  buildType: e.BUILD_TYPE,
  appEnv: e.APP_ENV,
  bundleName: e.BUNDLE,
  hap: e.HAP,
  sha256: e.SHA,
  builtAt: new Date().toISOString()
}, null, 2) + "\n");
'

if [ "$LOCAL_ONLY" -eq 1 ]; then
  echo "local-only build: $OUT_HAP (not published; ALLOW_DIRTY_HAP=1 never publishes)" >&2
  exit 0
fi

# HarmonyStore manifest. Generated even with --no-publish so it can be
# imported later with:
#   npm --prefix ../harmonystore/server run import:app -- <manifest>
STORE_ICON="wallet-app-icon.png"
cp -f "$OHOS_DIR/AppScope/resources/base/media/app_icon.png" "$OUT_DIR/$STORE_ICON"
MANIFEST="$OUT_DIR/harmonystore-$STORE_APP_ID-$VERSION.json"
STORE_MANIFEST="$MANIFEST" STORE_APP_ID="$STORE_APP_ID" \
  STORE_NAME="${HARMONYSTORE_NAME:-Bigt-Ai Wallet}" \
  STORE_SUMMARY="${HARMONYSTORE_SUMMARY:-Bigt-Ai blockchain wallet for HarmonyOS.}" \
  STORE_DESCRIPTION="${HARMONYSTORE_DESCRIPTION:-Bigt-Ai blockchain wallet. HarmonyOS ArkWeb shell for the wallet web app at https://wallet.bigt.ai.}" \
  STORE_DEVELOPER="${HARMONYSTORE_DEVELOPER:-Bigt-Ai}" \
  STORE_CATEGORY="${HARMONYSTORE_CATEGORY:-Finance}" \
  STORE_PACKAGE="$BUNDLE" STORE_ICON_FILE="./$STORE_ICON" \
  STORE_HAP_FILE="./$NAME" STORE_FILENAME="$STORE_APP_ID-$VERSION.hap" \
  STORE_VERSION_NAME="$VERSION" STORE_VERSION_CODE="$VERSION_CODE" \
  STORE_MIN_API="${MIN_API_LEVEL:-12}" \
  STORE_CHANGELOG="${CHANGELOG:-HarmonyOS $BUILD_TYPE build $VERSION (${SOURCE_COMMIT:0:12}).}" \
  STORE_FEATURED="${FEATURED:-false}" node -e '
const fs = require("fs");
const e = process.env;
const manifest = {
  id: e.STORE_APP_ID,
  name: e.STORE_NAME,
  summary: e.STORE_SUMMARY,
  description: e.STORE_DESCRIPTION,
  developer: e.STORE_DEVELOPER,
  category: e.STORE_CATEGORY,
  packageName: e.STORE_PACKAGE,
  featured: e.STORE_FEATURED === "true",
  iconFile: e.STORE_ICON_FILE,
  screenshotFiles: [],
  version: {
    versionName: e.STORE_VERSION_NAME,
    versionCode: Number(e.STORE_VERSION_CODE),
    minApiLevel: Number(e.STORE_MIN_API),
    changelog: e.STORE_CHANGELOG,
    file: e.STORE_HAP_FILE,
    fileName: e.STORE_FILENAME
  }
};
fs.writeFileSync(e.STORE_MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
'
echo "manifest: $MANIFEST"

if [ "$PUBLISH" -eq 1 ]; then
  [ -d "$HARMONYSTORE_DIR/server" ] || {
    echo "HarmonyStore not found at $HARMONYSTORE_DIR — pass --harmonystore=DIR or --no-publish" >&2
    exit 1
  }
  echo "Publishing $STORE_APP_ID $VERSION to HarmonyStore ($HARMONYSTORE_DIR)…"
  ( cd "$HARMONYSTORE_DIR" && npm --prefix server run import:app -- "$MANIFEST" )
fi

if [ "$INSTALL" -eq 1 ]; then
  "$HC" install -r "$OUT_HAP"
  "$HC" shell aa start -a "$ABILITY" -b "$BUNDLE"
fi

echo "done: $OUT_HAP ($VERSION / $VERSION_CODE, $BUNDLE)"
