#!/usr/bin/env bash
#
# Build, sign and install the Bigt-Ai Wallet HarmonyOS shell.
#
# Required:
#   KEYSTORE KEY_ALIAS KEY_PASSWORD STORE_PASSWORD APP_CERT PROFILE
#   (PROFILE is the AGC debug profile for bundle ai.bigt.wallet)
#
# Optional: BUNDLE, ABILITY, BUILD_MODE (debug|release), --install
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CLT=${CLT:-$HOME/ohos-sdk/hmos26/command-line-tools}
HC=${HC:-$HOME/ohos-sdk/sdk/toolchains/hdc}
BUNDLE=${BUNDLE:-ai.bigt.wallet}
ABILITY=${ABILITY:-EntryAbility}
BUILD_MODE=${BUILD_MODE:-debug}
HAP="$ROOT/entry/build/default/outputs/default/entry-default-unsigned.hap"
SIGNED_HAP="$ROOT/entry/build/default/outputs/default/entry-default-signed.hap"
SIGN_TOOL="$CLT/sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar"
INSTALL=0
[[ ${1:-} == --install ]] && INSTALL=1

for var in KEYSTORE KEY_ALIAS KEY_PASSWORD STORE_PASSWORD APP_CERT PROFILE; do
  if [[ -z ${!var:-} ]]; then
    echo "Missing $var. See the header of this script." >&2
    exit 1
  fi
done
for file in "$KEYSTORE" "$APP_CERT" "$PROFILE"; do
  [[ -f $file ]] || { echo "Not found: $file" >&2; exit 1; }
done

export DEVECO_SDK_HOME="$CLT/sdk" HOS_SDK_HOME="$CLT/sdk" OHOS_SDK_HOME="$CLT/sdk"
export PATH="$HOME/.local/bin:$CLT/bin:$CLT/tool/node/bin:$PATH"

( cd "$ROOT" && hvigorw assembleHap --mode module -p product=default -p buildMode="$BUILD_MODE" --no-daemon )

java -jar "$SIGN_TOOL" sign-app -mode localSign \
  -keystoreFile "$KEYSTORE" -keyAlias "$KEY_ALIAS" \
  -keyPwd "$KEY_PASSWORD" -keystorePwd "$STORE_PASSWORD" \
  -appCertFile "$APP_CERT" -profileFile "$PROFILE" \
  -inFile "$HAP" -outFile "$SIGNED_HAP" -signAlg SHA256withECDSA

echo "Signed HAP: $SIGNED_HAP"

if [[ $INSTALL -eq 1 ]]; then
  "$HC" install -r "$SIGNED_HAP"
  "$HC" shell aa start -a "$ABILITY" -b "$BUNDLE"
fi
