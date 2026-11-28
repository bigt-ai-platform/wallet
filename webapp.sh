#!/usr/bin/env bash
# webapp.sh — build the standalone Android app (Capacitor wrap of the wallet web
# export), install it on a USB device, and launch it. Mirrors ../dai/webapp.sh.
#
#   ./webapp.sh                    # export web → cap sync → assembleDebug → install + launch
#   ./webapp.sh --device=ALHX6R…   # pick a device when several are attached
#   ./webapp.sh --skip-build       # reuse the built APK (install + launch only)
#   ./webapp.sh --no-install       # build the APK only
#   ./webapp.sh --force-reinstall  # uninstall first when install -r cannot update (wipes app data)
#   ./webapp.sh --release          # assembleRelease (needs webapp/keystore.properties, pinned in signing.sha256)
#   ./webapp.sh --aab              # signed App Bundle
#   ./webapp.sh --env=production   # OTA release channel baked into the app
#   ./webapp.sh --with-p2p         # run the P2P engine on the host, bake its URL, reverse its port
#   ./webapp.sh --stop-p2p         # stop the engine started by --with-p2p
#
# Dev: the wallet's default node is http://localhost:8088 — reverse it (plus any
# extra ports in REVERSE_PORTS) so the device reaches a local node. For prod,
# the app's built-in https node URLs are used.
#
# P2P: the P2P settlement engine is a host-side service (services/p2p-engine),
# never started by the app. The WebView's 127.0.0.1 is the *phone*, so the
# engine is unreachable unless it is both running on this host and reversed via
# `adb reverse`. --with-p2p does all three: bakes EXPO_PUBLIC_P2P_ENGINE_URL
# into the web export (the static export has IS_DEV=false, so without this the
# P2P screen shows "not configured"), starts the engine (mem store, no chain),
# and reverses P2P_PORT. The engine outlives this script — stop it with
# --stop-p2p. Build a real-L0 engine or the pg stack for anything but the UI.
#
# Env: ADB, DEVICE, JAVA_HOME (JDK 21), ANDROID_HOME, REVERSE_PORTS, OUT_DIR,
#      APP_ENV (OTA channel), APP_VERSION/APP_VERSION_NAME/APP_VERSION_CODE,
#      P2P_PORT, P2P_ENGINE_URL, P2P_REBUILD=1 (force the engine bundle build).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

WEBAPP_DIR="$ROOT/webapp"
WEB_DIR="$ROOT/expo-app"
OUT_DIR="${OUT_DIR:-$ROOT/out}"
BUILD_TYPE="debug"
SKIP_BUILD=0
DO_INSTALL=1
DO_LAUNCH=1
FORCE_REINSTALL=0
DEVICE="${DEVICE:-}"
APP_ENV="${APP_ENV:-preview}"

# P2P settlement engine (dev, --with-p2p): host-side service the device reaches
# through adb reverse. The app's compiled-in dev default is the same loopback
# URL, so the bake and the reverse must agree on P2P_PORT.
WITH_P2P=0
STOP_P2P=0
P2P_PORT="${P2P_PORT:-8108}"
P2P_ENGINE_URL="${P2P_ENGINE_URL:-http://127.0.0.1:${P2P_PORT}}"
P2P_PID=""
P2P_PIDFILE="$OUT_DIR/p2p-engine.pid"
P2P_LOG="$OUT_DIR/p2p-engine.log"

# Wallet node (dev) + anything extra; space/comma separated.
REVERSE_PORTS=(${REVERSE_PORTS:-8088})
PKG="ai.bigt.wallet"
ACTIVITY="$PKG/.MainActivity"

for a in "$@"; do
  case "$a" in
    --device=*) DEVICE="${a#--device=}" ;;
    --env=*) APP_ENV="${a#--env=}" ;;
    --release) BUILD_TYPE="release" ;;
    --aab) BUILD_TYPE="aab" ;;
    --skip-build) SKIP_BUILD=1 ;;
    --no-install) DO_INSTALL=0 ;;
    --no-launch) DO_LAUNCH=0 ;;
    --force-reinstall) FORCE_REINSTALL=1 ;;
    --with-p2p) WITH_P2P=1 ;;
    --stop-p2p) STOP_P2P=1 ;;
    --help|-h) sed -n '2,31p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 1 ;;
  esac
done

# Test-only switches must never be baked into a shipped artifact, even when the
# caller's shell exported them. Debug/demo builds keep them for the harness.
if [ "$BUILD_TYPE" = "release" ] || [ "$BUILD_TYPE" = "aab" ]; then
  export EXPO_PUBLIC_E2E_AUTOCONFIRM=0
  export EXPO_PUBLIC_E2E_ALLOW_TESTNET=0
fi

# Release version identity for the OTA updater: baked into the APK (gradle
# versionName/versionCode via patch-android.mjs) and written into the manifest
# by deploy.apk.sh. versionCode is a monotonic integer derived from semver so
# the on-device updater can compare regardless of tag formatting. Resolved from
# the highest semver tag (version.mjs), never `git describe`, which follows
# ancestry and silently goes backwards after a rebase/cherry-pick re-tags.
VERSION_MJS="$WEBAPP_DIR/scripts/version.mjs"
if [ -z "${APP_VERSION_NAME:-}" ]; then
  APP_VERSION_NAME="${APP_VERSION:-$(node "$VERSION_MJS" name)}"
fi
APP_VERSION_CODE="${APP_VERSION_CODE:-$(node "$VERSION_MJS" code "$APP_VERSION_NAME")}"
[ "${APP_VERSION_CODE:-0}" -gt 0 ] || APP_VERSION_CODE="$(git rev-list --count HEAD 2>/dev/null || echo 1)"
export APP_VERSION_NAME APP_VERSION_CODE
# Release channel the OTA updater checks; inlined into the web bundle.
export EXPO_PUBLIC_APK_ENV="${EXPO_PUBLIC_APK_ENV:-$APP_ENV}"
# Version shown in Settings/About; inlined into the web bundle.
export EXPO_PUBLIC_APP_VERSION="$APP_VERSION_NAME"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
pass() { echo -e "  ${GREEN}PASS${NC} $1"; }
warn() { echo -e "  ${YELLOW}WARN${NC} $1"; }
info() { echo -e "${YELLOW}[INFO]${NC} $1"; }
die()  { echo -e "${RED}[FAIL]${NC} $1" >&2; exit 1; }

APK="$WEBAPP_DIR/android/app/build/outputs/apk/$BUILD_TYPE/app-$BUILD_TYPE.apk"
if [ "$BUILD_TYPE" = "aab" ]; then
  APK="$WEBAPP_DIR/android/app/build/outputs/bundle/release/app-release.aab"
  DO_INSTALL=0
fi

ADB="${ADB:-}"
if [ -z "$ADB" ]; then
  for c in "$(command -v adb 2>/dev/null || true)" \
           "${ANDROID_HOME:-}/platform-tools/adb" "$HOME/android-sdk/platform-tools/adb" \
           "$HOME/Android/Sdk/platform-tools/adb" /opt/android-sdk/platform-tools/adb; do
    [ -n "$c" ] && [ -x "$c" ] && { ADB="$c"; break; }
  done
fi

resolve_device() {
  [ "$DO_INSTALL" -eq 0 ] && return 0
  [ -n "$ADB" ] && [ -x "$ADB" ] || die "adb not found — set ADB="
  mapfile -t DEVS < <("$ADB" devices | awk 'NR>1 && $2=="device" {print $1}')
  if [ -n "$DEVICE" ]; then
    "$ADB" -s "$DEVICE" get-state >/dev/null 2>&1 || die "device '$DEVICE' not attached"
  elif [ "${#DEVS[@]}" -eq 1 ]; then DEVICE="${DEVS[0]}"
  elif [ "${#DEVS[@]}" -eq 0 ]; then die "no device attached"
  else die "multiple devices: ${DEVS[*]} — pass --device=<serial>"; fi
  pass "device $DEVICE"
}

# Capacitor's CLI hard-fails on Node <22. Prefer a Node >=22 already on this
# machine (PATH, /opt/node*, nvm) over the default `node`, which may be older.
node_ge_22() { [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; }
resolve_node() {
  local c d dir
  local -a cands=()
  command -v node >/dev/null 2>&1 && cands+=("$(command -v node)")
  for d in /opt/node*/bin "$HOME"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && cands+=("$d/node")
  done
  for c in "${cands[@]}"; do
    node_ge_22 "$c" || continue
    dir="$(dirname "$c")"
    case ":$PATH:" in *":$dir:"*) return 0 ;; esac
    export PATH="$dir:$PATH"
    info "node $($c -p 'process.versions.node') → $c"
    return 0
  done
  die "Capacitor needs Node >=22 but none was found — install Node 22+ (e.g. /opt/node22) or set PATH"
}

resolve_jdk() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then return 0; fi
  local c
  for c in "$HOME/.sdkman/candidates/java"/* /usr/lib/jvm/*21* /opt/*jdk*21* "$OUT_DIR/cache/jdk21"; do
    [ -x "$c/bin/javac" ] && { export JAVA_HOME="$c"; return 0; }
  done
  local dest="$OUT_DIR/cache/jdk21"
  info "no JDK 21 found — downloading Temurin 21 to $dest…"
  mkdir -p "$dest"
  curl -sfL --retry 3 -o "$OUT_DIR/cache/jdk21.tar.gz" \
    "https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jdk/hotspot/normal/eclipse" \
    || die "JDK 21 download failed — install a JDK 21 and set JAVA_HOME"
  tar xzf "$OUT_DIR/cache/jdk21.tar.gz" -C "$dest" --strip-components=1
  rm -f "$OUT_DIR/cache/jdk21.tar.gz"
  export JAVA_HOME="$dest"
}

resolve_android_sdk() {
  [ -n "${ANDROID_HOME:-}" ] && { export ANDROID_SDK_ROOT="$ANDROID_HOME"; return 0; }
  for c in "$HOME/android-sdk" "$HOME/Android/Sdk" /opt/android-sdk /usr/lib/android-sdk; do
    [ -d "$c" ] && { export ANDROID_HOME="$c" ANDROID_SDK_ROOT="$c"; return 0; }
  done
  die "Android SDK not found — set ANDROID_HOME"
}

# Every workspace package the app imports resolves to its compiled dist/
# (gitignored), so build them before any export. A stale dist bakes an old
# package into the bundle and a missing export only fails at runtime in the
# browser (the v1.0.91 web build shipped `checkP2pFill is not a function`
# because p2p-protocol/dist predated that export).
build_workspace_packages() {
  for pkg in bigt-ai-ts chain-discovery did mobile-control p2p-protocol record-sig; do
    ( cd "$ROOT/packages/$pkg" && npm run build >/dev/null 2>&1 ) || die "build $pkg failed"
  done
}

build_web_export() {
  info "Exporting the wallet web build (expo export)…"
  build_workspace_packages
  # --clear: EXPO_PUBLIC_APP_VERSION is inlined by the babel transform, but
  # Metro's cache key ignores env values, so without it the bundle keeps the
  # APP_VERSION baked the first time (Settings/About showed a stale version).
  ( cd "$WEB_DIR" && CI=1 EXPO_NO_TELEMETRY=1 npx expo export --platform web --output-dir dist --clear ) \
    || die "expo export failed"
  [ -f "$WEB_DIR/dist/index.html" ] || die "export produced no expo-app/dist/index.html"
  pass "web export → expo-app/dist"
}

build_apk() {
  info "Syncing Capacitor + building $BUILD_TYPE APK…"
  # patch-android verifies the production keystore through keytool, so resolve
  # the toolchain before the sync rather than just before gradle.
  resolve_node; resolve_jdk; resolve_android_sdk
  # android/ is generated and gitignored — bootstrap it on a fresh checkout.
  if [ ! -d "$WEBAPP_DIR/android" ]; then
    info "no android platform yet — npx cap add android"
    ( cd "$WEBAPP_DIR" && npx cap add android && npx capacitor-assets generate --android ) \
      || die "cap add android failed"
  fi
  ( cd "$WEBAPP_DIR" && npx cap sync android && node scripts/patch-android.mjs ) || die "cap sync failed"
  local task="assembleDebug"
  [ "$BUILD_TYPE" = "release" ] && task="assembleRelease"
  [ "$BUILD_TYPE" = "aab" ] && task="bundleRelease"
  ( cd "$WEBAPP_DIR" && ./android/gradlew -p android -Dorg.gradle.java.home="$JAVA_HOME" "$task" ) \
    || die "gradle $task failed"
  [ -f "$APK" ] || die "APK not found: $APK"
  pass "built $APK ($(du -h "$APK" | cut -f1))"
}

install_and_run() {
  local out
  if out="$("$ADB" -s "$DEVICE" install -r "$APK" 2>&1)"; then
    pass "installed $PKG"
  else
    printf '%s\n' "$out" >&2
    if [ "$FORCE_REINSTALL" -eq 1 ]; then
      warn "--force-reinstall: uninstalling $PKG (all its app data is lost)"
      "$ADB" -s "$DEVICE" uninstall "$PKG" >/dev/null 2>&1 || true
      if ! out="$("$ADB" -s "$DEVICE" install "$APK" 2>&1)"; then
        printf '%s\n' "$out" >&2
        die "adb install failed"
      fi
      pass "installed $PKG (fresh install — previous app data was wiped)"
    else
      die "adb install -r failed: the installed $PKG cannot be updated in place (see the reason above). Pass --force-reinstall to uninstall it first — that wipes its data."
    fi
  fi
  for p in "${REVERSE_PORTS[@]}"; do [ -n "$p" ] && "$ADB" -s "$DEVICE" reverse "tcp:$p" "tcp:$p" >/dev/null 2>&1 || true; done
  pass "reversed ${REVERSE_PORTS[*]} → host"
  if [ "$DO_LAUNCH" -eq 1 ]; then
    "$ADB" -s "$DEVICE" shell am force-stop "$PKG" >/dev/null 2>&1 || true
    "$ADB" -s "$DEVICE" shell am start -n "$ACTIVITY" >/dev/null 2>&1 || die "am start failed"
    pass "launched $ACTIVITY"
  fi
}

# ── P2P settlement engine (dev; see the header) ─────────────────────────────
# The device only reaches the engine through the adb reverse of P2P_PORT: the
# export bakes http://127.0.0.1:${P2P_PORT}, which without a reverse is the
# phone's own loopback. The script does both (reverse in install_and_run).
build_p2p_engine() {
  local bundle="$ROOT/services/p2p-engine/dist/server.bundle.mjs"
  if [ -f "$bundle" ] && [ "${P2P_REBUILD:-0}" != "1" ]; then return 0; fi
  info "Building the p2p engine bundle (P2P_REBUILD=1 forces this)…"
  build_workspace_packages
  ( cd "$ROOT/services/p2p-engine" && npm run build >/dev/null 2>&1 && npm run bundle >/dev/null 2>&1 ) \
    || die "build/bundle p2p-engine failed"
}

start_p2p_engine() {
  if curl -sf "http://127.0.0.1:${P2P_PORT}/healthz" >/dev/null 2>&1; then
    pass "p2p engine already up on $P2P_ENGINE_URL"
    return 0
  fi
  build_p2p_engine
  mkdir -p "$OUT_DIR"
  info "Starting the p2p engine on $P2P_ENGINE_URL (mem store, no chain)…"
  # mem store + insecure PayPal + no chain: the P2P UI (order book, profiles,
  # swaps) needs no L0/L1 — the same recipe as e2e/e2etest.sh start_p2p_engine.
  # CORS_ORIGIN covers the Capacitor WebView origin (http://localhost).
  PORT="$P2P_PORT" HOST=127.0.0.1 \
    SETTLEMENT_STORE=mem \
    SETTLEMENT_PAYPAL_INSECURE=1 \
    SETTLEMENT_ADMIN_TOKEN=adm \
    CORS_ORIGIN="http://localhost,http://127.0.0.1" \
    nohup node "$ROOT/services/p2p-engine/dist/server.bundle.mjs" >"$P2P_LOG" 2>&1 &
  P2P_PID=$!
  echo "$P2P_PID" >"$P2P_PIDFILE"
  disown "$P2P_PID" 2>/dev/null || true
  local i
  for i in $(seq 1 60); do
    curl -sf "http://127.0.0.1:${P2P_PORT}/healthz" >/dev/null 2>&1 && break
    if ! kill -0 "$P2P_PID" 2>/dev/null; then
      tail -n 20 "$P2P_LOG" 2>/dev/null >&2 || true
      die "p2p engine exited at startup — see $P2P_LOG"
    fi
    sleep 0.5
  done
  curl -sf "http://127.0.0.1:${P2P_PORT}/healthz" >/dev/null 2>&1 \
    || die "p2p engine not ready on $P2P_ENGINE_URL — see $P2P_LOG"
  pass "p2p engine up (pid $P2P_PID, log $P2P_LOG)"
  info "The engine keeps running after this script. Stop it with: ./webapp.sh --stop-p2p"
}

stop_p2p_engine() {
  local pid=""
  [ -f "$P2P_PIDFILE" ] && pid="$(cat "$P2P_PIDFILE" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    rm -f "$P2P_PIDFILE"
    pass "stopped the p2p engine (pid $pid)"
    return 0
  fi
  rm -f "$P2P_PIDFILE"
  if curl -sf "http://127.0.0.1:${P2P_PORT}/healthz" >/dev/null 2>&1; then
    warn "something is listening on :${P2P_PORT} but there is no pidfile — stop it manually (e.g. e2e or p2pdemo.sh)"
  else
    info "no p2p engine on :${P2P_PORT}"
  fi
}

if [ "$STOP_P2P" -eq 1 ]; then
  stop_p2p_engine
  exit 0
fi

resolve_device
if [ "$WITH_P2P" -eq 1 ]; then
  # Bake the engine URL into the export (a static export has IS_DEV=false, so
  # the app has no engine URL otherwise) and reverse its port for the device.
  export EXPO_PUBLIC_P2P_ENGINE_URL="$P2P_ENGINE_URL"
  p2p_reversed=0
  for p in "${REVERSE_PORTS[@]}"; do
    if [ "$p" = "$P2P_PORT" ]; then p2p_reversed=1; fi
  done
  [ "$p2p_reversed" -eq 1 ] || REVERSE_PORTS+=("$P2P_PORT")
  info "P2P engine baked into the export: $P2P_ENGINE_URL (port $P2P_PORT reversed)"
fi
if [ "$SKIP_BUILD" -eq 0 ]; then
  build_web_export
  build_apk
else
  [ -f "$APK" ] || die "--skip-build: no APK at $APK"
  warn "reusing existing $APK"
  if [ "$WITH_P2P" -eq 1 ]; then
    warn "--skip-build: the reused APK keeps the P2P engine URL baked at its build — rerun without --skip-build to bake $P2P_ENGINE_URL"
  fi
fi
if [ "$WITH_P2P" -eq 1 ]; then
  if [ "$DO_INSTALL" -eq 1 ]; then
    start_p2p_engine
  else
    warn "--no-install/--aab: skipping the engine and the adb reverse (nothing to reach it from)"
  fi
fi
# A published APK must be connectable to the exact source and version it was
# built from. deploy.apk.sh refuses --skip-build without this record, so a stale
# APK in the build directory cannot be uploaded under a newly computed manifest.
write_build_metadata() {
  mkdir -p "$OUT_DIR"
  node -e '
const fs = require("fs");
const crypto = require("crypto");
const cp = require("child_process");
const [apk, buildType, name, code, appEnv, root, out] = process.argv.slice(1);
const sha256 = crypto.createHash("sha256").update(fs.readFileSync(apk)).digest("hex");
const sourceCommit = cp.execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const sourceDirty = cp.execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }).trim() !== "";
fs.writeFileSync(out, JSON.stringify({ sourceCommit, sourceDirty, versionName: name, versionCode: Number(code), buildType, appEnv, apk: require("path").basename(apk), sha256, builtAt: new Date().toISOString() }, null, 2) + "\n");
' "$APK" "$BUILD_TYPE" "$APP_VERSION_NAME" "$APP_VERSION_CODE" "$APP_ENV" "$ROOT" "$OUT_DIR/apk-build.json" \
    || die "could not write build metadata"
}

# Last gate before the artifact reaches a device or an upload: a non-production
# signing key makes every upgrade of the installed app fail as incompatible.
node "$WEBAPP_DIR/scripts/signing.mjs" artifact "$APK" \
  || die "$APK is not signed with the production key — see above"
# A stale Android package (cap sync does not rename it) installs alongside the
# real app instead of upgrading it, so the wallet file lands in the wrong app.
node "$WEBAPP_DIR/scripts/appid.mjs" artifact "$APK" \
  || die "$APK declares the wrong Android package — see above"
# Provenance belongs to the artifact that was just built. `--skip-build` reuses
# an existing APK, so it must not refresh the metadata to name the current HEAD
# and time (deploy.apk.sh would then publish old bytes under a new candidate).
# It requires the original record written by the real build instead.
if [ "$SKIP_BUILD" -eq 0 ]; then
  write_build_metadata
else
  [ -f "$OUT_DIR/apk-build.json" ] || warn "--skip-build: no $OUT_DIR/apk-build.json; deploy.apk.sh will refuse to publish this APK"
fi
if [ "$DO_INSTALL" -eq 1 ]; then install_and_run; else info "APK ready: $APK"; fi
