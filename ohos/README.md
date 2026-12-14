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

## Build, sign and publish

Requires a HarmonyOS debug profile for `ai.bigt.wallet` (AppGallery Connect →
Profiles → Add → Debug, bound to the device UDID) and the matching AGC debug
certificate. The defaults expect them in `~/wallet-sign/`:

```
~/wallet-sign/wallet-debug.p12   # KEYSTORE, alias wallet
~/wallet-sign/pw.txt             # KEY_PASSWORD / STORE_PASSWORD
~/wallet-sign/wallet-debug.cer   # APP_CERT
~/wallet-sign/debug.p7b          # PROFILE
```

Build, sign, verify and add to the sibling HarmonyStore (`../harmonystore`):

```bash
./deploy.happ.sh                    # preview debug HAP + store import
./deploy.happ.sh --release          # release-mode HAP (requires clean tagged HEAD)
./deploy.happ.sh --no-publish       # build/sign + write manifest only
./deploy.happ.sh --skip-build       # reuse the existing unsigned HAP
./deploy.happ.sh --install          # also hdc install + launch on the device
```

`deploy.happ.sh` writes `out/wallet-<env>-<type>-<version>.hap`,
`out/hap-build.json` and a HarmonyStore manifest
`out/harmonystore-wallet-<version>.json`. Publishing calls HarmonyStore's
`npm --prefix server run import:app -- <manifest>`, which uploads the HAP to
its configured S3 storage and adds the catalog entry/version (app id `wallet`,
bundle `ai.bigt.wallet`); `--no-publish` still writes that manifest for a
manual import. Signing paths/credentials can be overridden with `KEYSTORE`,
`KEY_ALIAS`, `KEY_PASSWORD`, `STORE_PASSWORD`, `APP_CERT`, `PROFILE`, or
`SIGN_DIR`. `HVIGORW` selects the hvigor wrapper (defaults to a working
`~/.local/bin/hvigorw`, else `$CLT/bin/hvigorw`).

For a direct build+install of an existing checkout (no store publish):

```bash
KEYSTORE=~/wallet-sign/wallet-debug.p12 KEY_ALIAS=wallet \
KEY_PASSWORD="$(cat ~/wallet-sign/pw.txt)" \
STORE_PASSWORD="$(cat ~/wallet-sign/pw.txt)" \
APP_CERT=~/wallet-sign/wallet-debug.cer \
PROFILE=~/wallet-sign/debug.p7b \
./build_and_install.sh --install
```

If `ai.bigt.wallet` conflicts with an existing AGC package, register a
different package (for example `ai.bigt.wallet.harmony`), change
`bundleName` in `AppScope/app.json5`, and use a profile for that bundle.

Never commit profiles, certificates or keystores; `ohos/.gitignore` excludes
them and `local.properties`.
