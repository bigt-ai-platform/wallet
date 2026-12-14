# Bigt-Ai Wallet for HarmonyOS

ArkTS/ArkWeb shell for the wallet web app (`https://wallet.bigt.ai`), matching
the production bundle id `ai.bigt.wallet`.

## What it does

- `entry/src/main/ets/pages/Index.ets` loads `https://wallet.bigt.ai` in an
  ArkWeb `Web` component with JavaScript, DOM storage and file access enabled.
- HTTPS only (`MixedMode.None`), `INTERNET` permission, back-gesture handling.
- This is a WebView shell around the existing Expo web build, not a native
  React Native port. Native-only pieces (secure hardware-backed key storage,
  camera scanner, file import picker) need ArkWeb bridges/native modules later.

## Build and install

Requires a HarmonyOS debug profile for `ai.bigt.wallet` (Profile → Add →
Debug, certificate `hiddify-debug`, device UDID) and the AGC-issued debug
certificate for that bundle.

```bash
KEYSTORE=~/hiddify-sign/hiddify.p12 KEY_ALIAS=hiddify \
KEY_PASSWORD="$(cat ~/hiddify-sign/pw.txt)" \
STORE_PASSWORD="$(cat ~/hiddify-sign/pw.txt)" \
APP_CERT=~/hiddify-sign/hiddify-debug.cer \
PROFILE=~/wallet-sign/debug.p7b \
./build_and_install.sh --install
```

If `ai.bigt.wallet` conflicts with an existing AGC package, register a
different package (for example `ai.bigt.wallet.harmony`), change
`bundleName` in `AppScope/app.json5`, and use a profile for that bundle.

Never commit profiles, certificates or keystores; `ohos/.gitignore` excludes
them and `local.properties`.
