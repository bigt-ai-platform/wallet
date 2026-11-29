# AGENTS.md

## Demo assets: never spend production funds

The P2P demo screenshots/PDFs are produced by the **funds-free** harness:
`./p2pdemo.sh capture walkthrough` → `e2e/capture-p2p-cny.mjs`, which runs a
local `p2p-engine` with a memory store and no chain client (synthetic lock and
release hashes). Nothing leaves a wallet. The demo is **BIG → CNY over WeChat**
only. Pass `LANGS=en,zh,de,…` to shoot the wallet UI in several languages: each
shot lands as `p2p-cny-wechat-NN-*-<lang>.png` and `scripts/docs-pdf.mts`
prefers `<file>-<lang>.png`, falling back to English — so a wallet set to
Chinese opens a Chinese PDF with a Chinese UI in the screenshots.

The screenshots **and the rendered PDFs** are gitignored build artifacts
(`docs/*-demo/assets/screenshots/`, `docs/*-demo/assets/*.pdf`). Nothing under
those paths is committed any more: a fresh checkout runs
`./p2pdemo.sh capture walkthrough`, then `scripts/publishpdf.sh`.
`gen-p2p-all-pdf.mjs` exits non-zero when an embedded shot is missing, so the
capture always runs first.

`scripts/publishpdf.sh` (`yarn publishpdf`) publishes every rendered guide PDF
to the public `apps` bucket under `wallet/docs/demo` on **s3.bigt.ai** — the
exact keys `expo-app/sources/lib/docs.ts` links to. It writes to the EU primary
and verifies each read site (us 302s to the primary, asia serves a GEO replica);
`--dry-run` prints the keys without touching the network. `scripts/docs-upload.sh`
is a deprecated alias.

`e2e/capture-p2p-prod.mjs` is an **operator-only** tool for a real
production-escrow capture. It refuses to run unless `ALLOW_REAL_FUNDS=1` is set,
because it funds a production wallet from a validator keystore and locks a real
BIG escrow on L0. Do not use it (or any other real-funds path) to produce demo
screenshots. If a demo vault ever needs to be unwound, use
`e2e/p2p-recover-escrow.mjs` (2-of-3: seller + buyer key).

## Remote integration tests are ported from the Java blockchain test suite

The remote (network/integration) TypeScript tests under
`packages/bigt-ai-ts/test/testintegration/` are **ports** of the corresponding
Java remote test classes in `../blockchain/layer0-mcmc/src/test/java/net/bigt-ai/mcmc/remote/`.

| TS test file | Java source (origin) |
|---|---|
| `RemoteTest.ts` | `RemoteTest.java` |
| `RemoteFromAddressTests.test.ts` | `RemoteFromAddressTests.java` |
| `RemoteTokenIT.test.ts` | `RemoteTokenTests.java` |
| `remoteorder.test.ts` | `RemoteOrderTests.java` |
| `token_and_bridge.test.ts` | `RemoteOrderAcrossRewardTests.java` / `RemoteOrderTests.java` |
| `RemoteBinaryTests.test.ts` | `RemoteBinaryTests.java` |
| `RemoteEpochRewardTests.test.ts` | `RemoteEpochRewardTests.java` |
| `RemoteFromAddressTests.test.ts` | `RemoteFromAddressTests.java` |
| `walletutil_integration.test.ts` | (wallet utils, no direct Java file) |
| `RemoteTransactionIT.test.ts` | (transaction/payment, no direct Java file) |

## Verification rule: Java first

The blockchain protocol logic lives in the Java codebase (`../blockchain`).
The TypeScript code is a **client port** of that logic. When a remote test fails,
**do not assume the TS test or the infra is the problem first.**

1. Reproduce and inspect the failing behavior.
2. Compare against the **Java remote test** and **Java implementation** in
   `../blockchain` (the origin). If Java behaves the same way, the TS port is
   faithful and the issue is in Java, the chain, or the infra.
3. Check the TS implementation (`packages/big-tangle-ts/src`) only if it
   diverges from the Java reference. TS test expectations mirror the Java test
   assertions exactly.

In short: **when there is a problem, check the Java implementation and Java test
first. The TS code is only there to test the TS implementation.**

## How the remote tests run

### 1. `e2eremote.sh` (TS remote tests, infra via `infra.sh` → Java `remote.sh`)
- Runs the TS remote tests under
  `packages/bigt-ai-ts/test/testintegration/`:
  ```
  cd packages/bigt-ai-ts && npx vitest run --exclude '**/RemoteTest.ts' test/testintegration/
  ```
- Infra is brought up through `e2e/infra.sh` (→
  `../blockchain/.../remote.sh infra`), so the TS tests run against the **same
  Java-built L0/L1/MCMC infra as the Java remote tests** — no docker-compose
  drift. `e2e/docker-compose.yml` is no longer used for the TS remote tests.
- Default ports: `18088` (L0), `18086` (L1) — forwarded to the tests via
  `TEST_CONTEXT_ROOT` / `TEST_L1_URL`. `remote.sh` must be started with
  `FUND_ENABLED` (`server.fundEnabled=true`), which it does by default.

### 2. `remote.sh` (maven/spring-boot, Java)
- Located in `../blockchain/layer0-mcmc/src/test/java/net/bigt-ai/mcmc/remote/remote.sh`.
- Starts L0/L1/MCMC via `mvn spring-boot:run` and runs the **Java** remote test
  classes. This is the reference/oracle for expected behavior.
- `e2e/infra.sh` is a thin wrapper that execs `remote.sh infra` (up) or
  `remote.sh stop` (down).

After any failing run, `e2eremote.sh` stops the infra via `infra.sh down`.

## Java build vs remote.sh
- `remote.sh` runs from the Java source via `mvn spring-boot:run`, so it always
  reflects the current `../blockchain` source. Rebuild `../blockchain` modules
  when the Java code changes:
  ```bash
  cd ../blockchain
  mvn package -DskipTests -pl layer0-server,l1-order-server -am
  ```
  (The old GHCR-image path with "Unresolved compilation problems" jars only
  applied to the removed docker-compose flow.)

## Notes as of 2026-10-11

- **L1 order/prediction chain wedge fixed (Java)**. The L1 chains have their own
  fresh genesis (`751b2006…`) but list L0 as `server.requester`; `syncChain`
  reward-synced L0's chain (genesis `b005e4de…`) anyway, importing 589 of L1's
  647 blocks as foreign, unconnectable history. L1's proposal reference-sweep
  then referenced those L0 blocks (`MissingPredecessor`), so its own beacons
  could never solidify and the chain wedged at cl 42 — every bc transfer
  (`order.spec.ts`, `trade.spec.ts` funding) timed out, and a bogus
  `FINALITY RECONCILE` loop treated the unrelated chains as a sibling fork.
  Fixed in `../blockchain` `SyncBlockService.remoteOnOurChain()`: a sync peer
  that does not serve our genesis block is provably on a different chain and is
  skipped for reward sync (non-chain transfers still arrive via
  `syncNonChained`; the bridge reads L0 over HTTP). Same-chain meshes are
  unaffected (they serve the genesis). `trade.spec.ts` also asserted the old SVG
  `trade-chart-price` while the web build renders the canvas `trade-chart-pro`
  (`lightweight-charts`); the chart assertion now accepts either. Full run:
  43 passed / 3 skipped / 0 failed (`trade.spec.ts` "renders a CNY-quoted
  market" now green). Rebuild `../blockchain` (`mvn install -pl
  bigt-ai-servercore`) before re-running so the running L1 picks up the jar.
- **Still pre-existing**: the repo-wide `vitest` collection of
  `expo-app/e2e/tests/*` dies with `truncated ML-DSA private key` (wallet unit
  tests are the `test/unit/` suites — 108 passing).
- **No standalone Chart screen**: it was removed (commit `9f85c11`) — the chart
  lives inside Spot/trade only, `chart.spec.ts` is gone, `e2etest.sh` runs only
  `order.spec.ts` in its order part, and `capture-order.mjs` captures the chart
  from the Spot screen (`ok order-06-chart`).

## Notes as of 2026-10-23

- **L1 peg-in needs a test-net issuance-key override (Java)**. `0a404ee89` /
  `daa5cbbe5` moved CROSSTANGLE mint validation from each node's
  `bridge.issuancePubKeyHex` to a key shipped in the build
  (`/<chainid>-issuance.pub`), whose private halves are operator-held prod
  secrets (`helper/prod/…/issuance-*.env`). The fulltest harness signs peg-ins
  with its deterministic `ISSUANCE_SEED=0x2222…`, so every L1 mint failed
  `L1 CROSSTANGLE issuance signature does not verify under the chain's issuance
  key`; the L1 genesis wallet then had **0** spend candidates and
  `order.spec.ts` / `trade.spec.ts` died at
  `calculateAllSpendCandidates(...)` (`Expected: > 0, Received: 0`).
  `remote.sh` cannot be fixed on its own (no matching private key exists), so
  `ChainIssuanceKey.resolve(params, configuredKey)` now lets an explicitly
  configured `bridge.issuancePubKeyHex` win on `TestParams` chains only —
  mainnet still uses the shipped key, so nodes cannot disagree on a mint there.
  Sanity check after an infra restart: the L1 genesis wallet (ML-DSA seed
  `0x01`) must have > 0 spend candidates before running order/trade.
- **`E2E_AUTOCONFIRM` hides the confirm sheet**: e2e web builds auto-approve
  `confirmImportant` (`TransactionConfirm.tsx`), so specs must not assert
  `confirm-transaction` — a buy/order click posts its signed request straight
  away. `p2p-page.spec.ts` now mocks `/orders/<id>/match` + `/swaps/mine` and
  asserts the payload. It also had to follow `checkP2pFill`'s remainder rule: an
  amount may not leave the ad below `minOrder` (20 USDT on a 25 USDT remainder
  leaves 35 CNY < 70, so it is rejected; 15 USDT → 105 CNY is allowed).
  `p2p-ui` part: 10/10 green.
## Notes as of 2026-11-01

- **Android payments failed on every binary chain write (fixed)**. The
  Capacitor app's `native-bridge.js` `convertBody()` UTF-8-decodes a
  `Uint8Array` request body before the native layer, so a signed transaction
  lost every non-UTF-8 byte to U+FFFD and grew (~300 → ~550 bytes); the node
  answered `ProtocolException … ArrayIndexOutOfBoundsException: arraycopy: last source index 658 out of
  bounds for byte[547]` at `TransactionOutput.parse` and the app showed that
  body verbatim. The web wallet was unaffected (browser sends the bytes
  as-is) and L1 orders were unaffected (JSON `{txhex}`), which is why only
  payments/saveBlock/signToken broke on device. Fixed with
  `expo-app/sources/services/binaryPost.ts` (`dataType: 'file'` + base64 +
  `responseType: 'arraybuffer'`, installed into `OkHttp3Util` from
  `app/_layout.tsx`); see `android.md` → **Binary POSTs**. Tests:
  `expo-app/sources/services/__tests__/binaryPost.test.ts`,
  `packages/bigt-ai-ts/test/utils/OkHttp3UtilTransportTest.ts`.
  The plugin import must stay **static**: `import('@capacitor/core')` becomes
  Metro's `_asyncRequire(id, {paths})`, which never settles in the WebView
  (payment stuck at "发送中…", no request made, no resource entry) — the
  first version of this fix hung exactly there until the import was made
  static.
- **The generated Gradle wrapper is pinned by `webapp/scripts/patch-android.mjs`**
  (8.14.3). A wrapper refresh to Gradle 9.6+ fails configuration with
  "relies on `org.gradle.api.problems.internal.InternalProblems`" because AGP
  8.13 still uses that removed internal API.

- **OS notifications now mirror `../dai`.** Android had no notification path at
  all (in-app banners only, no `POST_NOTIFICATIONS`, no channel). Ported dai's
  stack: `webapp/native/notifier/.../NotifierPlugin.java` (channel
  `wallet_events`, IMPORTANCE_HIGH, `notify({title,body,tag})`, tap → app),
  `expo-app/sources/services/nativeNotify.ts` (same four calls as dai's
  `lib/nativeNotify.ts`) and `systemNotifications.ts` (gate = Settings pref +
  OS permission + `document.visibilityState === 'hidden'`, mirroring dai's
  `lib/notify.ts`). `notifySystemMessage()` mirrors to the OS, so
  payment/order/P2P/prediction events land outside the app. `patch-android.mjs`
  copies the plugin, adds `POST_NOTIFICATIONS` and writes `ic_stat_wallet`.
  Verified on a debug build: channel present, `dumpsys notification` shows
  `pkg=ai.bigt.wallet tag=sys_…`, shade renders "Wallet / Payment finalized".
  Still process-alive only (WebView poller), same limitation dai documents.

- **Wallet unlock is credential-based after the first password unlock.** The
  lock screen now offers fingerprint/face/PIN (via the existing `DeviceAuth`
  plugin) instead of the password every time, like `../dai`'s remembered
  device. `services/walletRecall.ts` stores the password under
  `wallet.deviceUnlock`, which `storage/secureWeb.ts` routes to the
  Keystore-backed plugin (never localStorage); it is read only after
  `confirmWithDeviceUnlock()` succeeds and is dropped by Settings → *Unlock
  with fingerprint or face* or wallet deletion. Two bugs fixed on the way:
  `state/wallet` locked on AppState `inactive` (which the OS unlock prompt
  itself triggers, wiping the wallet mid-unlock — now `background` only), and
  the unlock was not remembered on create/import.
  Follow-up found on device: auto-opening `BiometricPrompt` on mount lost its
  `AuthenticationCallback` and the button stuck on "解锁中…" (the plugin call
  never resolved), so the prompt is now user-triggered and
  `confirmWithDeviceUnlock()` races a 90 s timeout.

- **One payment shows up as several TRANSFER blocks (branch blocks).** The
  node builds its block prototype from two tips (`CacheBlockPrototypeService`:
  `Block.createBlock(trunk, branch)`), so a mempool transaction is proposed
  into the trunk block *and* into branch siblings — the same tx hash appears in
  one block with positive depth and one or more with **negative** chainlength
  (verified on eu1: `7c30e864…` in 4098 + two −4098 blocks; same for every
  transfer there). Funds move once and the fee is charged once. The explorer
  now flags `chainlength < 0` as `branch` (`lib/blockinfo.ts`) and hides those
  rows behind a "显示分支块" toggle (count line shows
  `N 个区块 · 已隐藏 M 个分支块`), with a 分支 badge when shown.

## Notes as of 2026-11-02

- **P2P works with a legacy EC wallet again.** `P2pScreen` set `identity = null`
  for `keyType === 'EC'` (P2P signs with ML-DSA + a `did:key`), so an unlocked
  legacy secp256k1 wallet showed "请先解锁钱包" on the create form (the "create
  P2P buy shows unlock first" report) — the mine tab is the only place the create
  form lives. `p2pIdentityFromWallet` (`lib/p2pIdentity.ts`) now derives the P2P
  identity deterministically from the EC 32-byte secret (`PQKey.fromPrivateKeyHex`
  → ML-DSA seed); the EC address stays the receive/refund address. Covered by
  `lib/__tests__/p2pIdentity.test.ts` and
  `e2e/playwright/tests/p2p-legacy-wallet.spec.ts` (seeds a plain EC wallet,
  needs a P2P-enabled web build).
- **The wallet no longer auto-locks during its own OS unlock prompt.** On OEM
  builds the device-credential step of `BiometricPrompt` runs in another
  activity, so the WebView goes `background`; the AppState handler wiped the
  wallet mid-create/pay and the screen returned to "unlock first" after the
  user authenticated. `services/deviceAuth.ts` now counts in-flight prompts
  (`isDeviceUnlockPromptActive`) and the wallet locks on background only when no
  prompt is up (plus a 1.5 s settle re-check if the user really left). Plain
  (unencrypted) wallets are never moved to the locked state — they have no
  password to unlock them again.
- **Diagnosing the device wallet type**: the app is release-signed but
  `webapp.sh` builds a *debuggable* APK with the same cert, so installing it
  over the release app keeps the data and exposes `webview_devtools_remote`
  (`adb forward tcp:9333 localabstract:webview_devtools_remote_<pid>`, then CDP).
  The wallet itself is scrypt-encrypted, so key type was proven from chain
  history instead: `getBlockByHash` → the spending input's scriptSig has a
  33-byte secp256k1 pubkey (an ML-DSA pubkey is ~2.6 KB).
- **The pinned relay `https://92.5.34.128` works now (not just a cert problem).**
  s1002 ran only the seeds registry: there was no `/l0/` or `/l1/` route at all.
  Caddy there now proxies `/l0/*` → `https://eu1.bigt-ai.org`, `/l1/*` →
  `https://ordereu1.bigt-ai.org`, keeps `/getPeers`, and sets the global
  `default_sni 92.5.34.128` (Android sends no SNI for an IP-literal URL, which
  made Caddy answer `TLSV1_ALERT_INTERNAL_ERROR`). The IP cert is from Caddy's
  local CA (IP SAN, 12 h auto-renew); the app pins that root in
  `webapp/native/relay-ca/relay-ca.crt`, and `patch-android.mjs` trusts it
  **only** for `92.5.34.128` via `network_security_config.xml`. Verified on the
  phone: CapacitorHttp `POST https://92.5.34.128/l0|/l1/getChainNumber` → 200.
  The relay config is mirrored in `deploy/s1002-relay.caddy`; if Caddy's
  `/var/lib/caddy` is wiped the CA changes and the app must be rebuilt with the
  new root. Do not "fix" this by disabling verification or trusting system CAs.

- **P2P engine runtime image is ~2x smaller (206 MB vs 443 MB).** The runtime
  stage used to copy the build stage's full `node_modules` (installed with
  `--production=false`), `packages/` and `services/` — 443 MB / 141.6 MB
  compressed. It now ships only the 4.5 MB esbuild bundle plus the three
  packages the bundle keeps external (`pg`, `ajv`, `ajv-formats`, with the
  versions read from the build's resolution) → **206 MB / ~72 MB compressed**
  (remaining weight is the `node:20-slim` base; `node:20-alpine`/distroless
  would cut another ~60-80 MB). Verified the slim image boots in mem and blob
  modes, serves `/healthz` + `/capabilities`, accepts a DID-signed `POST
  /orders`, matches it and derives the 2-of-3 escrow address, and verifies a
  classic EC-DID signed read (same results as the old image).

- **Chinese P2P demo on the Android app (funds-free) + mobile PDF.** The
  on-device walkthrough is `e2e/capture-p2p-android-cny.mjs`: it starts a local
  memory-store `p2p-engine`, reverses it into the phone, drives the installed
  demo APK via its WebView devtools with two plain demo wallets (temporarily
  replacing the device wallet, backed up/restored in `finally`), and writes the
  14 `p2p-cny-wechat-NN-*-zh.png` shots. Rate is **BIG/CNY = 0.01** (10,000
  BIG → 100 CNY). Build the demo APK with
  `EXPO_PUBLIC_P2P_ENGINE_URL=http://127.0.0.1:18089 EXPO_PUBLIC_E2E_AUTOCONFIRM=1 APP_VERSION_NAME=1.0.124 APP_VERSION_CODE=1000124 ./webapp.sh --device=… --no-launch`,
  and reinstall the release APK afterwards. Mobile PDF:
  `DOCS_PDF_MOBILE=1 npx tsx scripts/docs-pdf.mts --md docs/p2p-demo/p2p.zh.md --out docs/p2p-demo/assets/p2p-android.zh.mobile.pdf --lang zh`
  (390×844 page, one section per page). Screenshots/PDFs stay gitignored.

## Notes as of 2026-11-05

- **Legacy EC wallets can sell BIG again (P2P funds gate).** The advisory
  `SETTLEMENT_ORDER_FUNDS_CHECK` read the token giver's balance at the
  **P2P DID's** key hash. A legacy EC wallet signs as an ML-DSA DID derived
  from its secret, so that key is not the wallet's EC address: a funded seller
  was rejected with `seller balance insufficient: 0 BIG on L0` (or, on a buy
  bid, `counterparty has insufficient BIG balance for this match`), e.g.
  selling 1000 BIG into a 1,000,000 BIG / 10 CNY bid (quoted 0.01 CNY). The
  client now attaches a funds proof to sell-ad and match bodies — `fundsDid`
  (classic did:key over the secp256k1 pubkey) + `fundsSignature` over the
  canonical payload including `fundsDid` — and the engine verifies it in
  `verifyFundsProof` (`src/sign.ts`), checks that EC h160, and stores it as
  `p2p_orders.funds_hash` (added by the boot ALTER) so book reads and matches
  keep using the right key. PQ wallets are unchanged (their DID key *is* the
  address) and send no proof. `funds_hash` is internal: stripped from the
  public book like `buyerReceiveAddress`. Tests: `funds.test.ts` (EC sell ad,
  buy-bid taker, tampered proof) and `p2pIdentity.test.ts`. The deployed
  `wallet-p2p-engine:latest` must be rebuilt/redeployed to pick this up.

- **P2P payment profiles are per rail; PayPal was only off in the engine env.**
  The Mine-tab profile form re-used one set of inputs for every method, so a
  WeChat account typed once was still in the fields when saving Alipay/bank.
  The form now loads the selected rail's saved profile (or clears) whenever the
  method or the saved list changes. PayPal never appeared because the shared
  engine's `SETTLEMENT_CNY_RAILS` was `wechat,alipay,bank`; it now includes
  `paypal` (`SETTLEMENT_FIAT_RAILS` is the newer name, `CNY_RAILS` still read).
  The rails are already protocol-supported, so no engine code changed.

- **A matched swap no longer vanishes when the engine rebuilds its projection.**
  In blob mode orders/swaps are replayed from L1-SOCIAL at boot. The replay
  dropped a `MATCHED` `social.p2p-swap` record whenever the ad's
  `social.p2p-order` was missing (engine-intake ads never anchor one) or its
  fill exceeded the projected remaining — `replay.ts` returned before
  `appendEvent`, so `/swaps/mine` lost the trade with no later transition to
  bring it back. The swap is now always appended (the order bookkeeping stays
  best-effort and reports a conflict), so a matched trade survives restarts and
  its parties can continue. Test: `replay.test.ts` "keeps an anchored swap when
  its engine-intake order is not on chain".

- **P2P: the seller can fund the escrow with one click, and the lock check accepts
  token aliases.** The matched-seller card had only a manual `txHash` field (send
  the tokens yourself, paste the hash). `fundEscrowAndLock` now sends
  `giveAmount` from the wallet to the swap's escrow address (`payOnLayer0`,
  P2SH-capable), polls L0 until CONFIRMED, then submits `escrow_lock` and
  presigns — the fiat leg stays manual (no WeChat/Alipay API; it is gated until
  ESCROW_LOCKED on purpose). Under it, `verifySettlement` compared the order's
  `giveToken` ("BIG", the token **name** the picker stores) with the escrow
  output's `token` ("bc", the id) **strictly**, so a correctly funded BIG lock
  failed with `insufficient`. `normalizeOutputs`/`outputsHistory` now attach the
  node's `tokennames` metadata to each row and `sameToken` matches any of
  token/id/symbol/name, so both spellings verify. Tests:
  `p2p-protocol/test/settlement.test.ts`, `chain.test.ts` metadata row.

- **P2P escrow funding is idempotent and its feedback is visible.** A first
  "Pay escrow & lock" click sent 1000 BIG but the auto-lock did not complete
  (the tx confirmed after the client's poll/while the tab was throttled), so the
  user saw "nothing happened" — the result banner is at the top of a long
  scroll page. The action now checks the escrow address for an existing
  confirmed output covering the amount (`fundedEscrowTx`) and reuses that tx
  hash instead of sending again, so a second click only locks. The notice effect
  scrolls the page to the banner, making every P2P result visible.

- **P2P presign is attempted automatically after every escrow lock.** The lock
  path skipped it when `caps.chain.l0` was falsy (an older/failed
  `/capabilities` fetch), leaving a locked escrow unarmed with only a manual
  Presign button — the reported "why not automatic presign?". It now always
  presigns after `escrow_lock` (3 attempts, 2.5 s apart: the app's selected L0
  node can lag the just-confirmed output) and shows `presignFailed` with the
  reason instead of hiding it; Presign remains for a retry. Presigning is still
  the seller's own key (the engine cannot sign for a party); it arms
  release/refund for automatic settlement.

- **P2P release address is store-only; a lost one can be repaired by the buyer.**
  `social.p2p-swap` omits the buyer's `receiveAddress` (privacy), and blob mode
  rebuilt swaps from that record, so after an engine restart a locked swap had
  no release destination: presign failed with `Address is too short` and
  `verifyChainPayment` had nowhere to pay. Stores now keep a `swap_receive`
  copy (`setSwapReceiveAddress`; blob meta, pg table) merged back into
  `getSwap`/`listSwaps*`, and every match event writes it. `/swaps/:id/receive-address`
  lets the **buyer** (only) repair an already-locked swap; `walletView` exposes
  `hasReceiveAddress` (boolean) so the buyer's card shows the save field. The
  seller cannot set it (that would let them redirect the buyer's tokens). If a
  swap is locked without it, the buyer must save it before the seller can
  presign/release. Tests: `blob.test.ts` restart merge, `funds.test.ts` route.

- **P2P match reminds the seller to fund the escrow.** The global
  `P2pEventWatcher` only emitted a generic "swap is now MATCHED" and skipped
  legacy EC wallets entirely (`keyType === 'EC'` → no identity), so a seller
  could sit on an unfunded match forever (and the user's wallet is EC). It now
  derives the identity with `p2pIdentityFromWallet` and, for a `MATCHED` swap
  where `sellerDid` is this wallet, raises an actionable
  `system.p2pFundEscrowTitle` / `p2pFundEscrowBody` notice ("You sold …
  fund the escrow and tap Pay escrow & lock") — including on the first poll, so
  a match made while the app was closed is not missed. The generic status
  notice still covers the other transitions. `matchNotified` is per session, so
  reopening the app re-reminds until the escrow is locked.

- **Incoming payments get a finality notification too.** `ChainEventWatcher`
  only followed *outgoing* tracked payments, so money arriving produced no
  message. `IncomingPaymentWatcher` (mounted beside it) polls this wallet's L0
  `getOutputsHistory` every 30 s with a `starttime` window (last poll − 10 min),
  groups confirmed outputs by tx+token, and raises `system.paymentReceivedTitle`
  / `paymentReceivedBody` ("{{amount}} {{token}} received. Tx …"). It skips
  change/self transfers (`fromaddress` = us), transactions in the local outgoing
  tracker, and coinbase outputs; the first run only seeds `lastTime=now`, so the
  wallet's history is not replayed as notifications, and at most 5 notices fire
  per tick after a long offline period. State (`seen` keys + `lastTime`) is
  persisted under `notifications/incoming`. Same process-alive/WebView poller
  limitation as the other watchers.

- **Taking a sell ad prefilled the buyer's release address.** `toggleOrder`
  cleared `buyRecv` for every ad, so tapping Buy on a `limit_sell` hit the
  app-side `!buyRecv.trim()` guard and showed the generic "Match failed" (the
  engine requires `receiveAddress` for the taker-buyer). It now defaults to
  `publicInfo.address` (and `submitBuy` falls back to it, disables Buy when
  empty, and uses `transaction.errRecipient` for the message). Also the taker
  profile gate now applies only to a **buy bid** (taker = seller); a buyer on a
  sell ad needs no collection profile.

- **Open P2P ads survive an engine restart.** Blob mode rebuilds orders from
  L1-SOCIAL, but the web/native client has no `P2P_SOCIAL_URL`, so ads are
  engine-intake and were lost on every deploy (the reported "seller p2p
  disappeared": the 1000 BIG / 3 CNY ad vanished at the v1.0.139 restart).
  `BlobSettlementStore` now persists each order to the `orders` collection
  (loaded into a cache once), re-seeds missing orders into the projection on
  `getOrder`/`listOrders`, and rewrites the stored copy on
  match/cancel/reopen/funds-hash changes. Chain-anchored orders still win in
  the projection; the blob copy is only the engine-intake fallback. Test:
  `blob.test.ts` "persists engine-intake orders across a projection rebuild".

- **A funded escrow no longer stays unlocked on a chain-read race.** After
  "Pay escrow & lock" sends the tokens, the app polls its own L0 view for
  CONFIRMED and then submits `escrow_lock` once. The engine reads a different
  node; if that node still says PENDING the transition fails 422 and the swap
  stays MATCHED with the tokens already in escrow (the "sent, nothing happened"
  / "first time failed, second fine" report). `lockAndPresign` now retries the
  transition up to 4 times, 4 s apart, for chain-verification errors only; the
  existing `fundedEscrowTx` pre-check keeps a retry from sending twice.

- **My swaps refreshes itself and "buyer paid" is a specific notice.** The P2P
  screen only refreshed on mount/tab change (or a manual Refresh tap), so the
  counterparty's "I have paid" sat invisible until the user reloaded. The Mine
  tab now polls `mySwaps` silently every 15 s and on app foreground, and
  `P2pEventWatcher` raises `system.p2pPaidTitle`/`p2pPaidBody` for a
  `PAYMENT_CLAIMED` transition where this wallet is the seller ("{{amount}}
  {{currency}} … check your {{rail}} account, then tap Confirm received")
  instead of the generic status line.

## Notes as of 2026-11-07

- **Ethereum (EVM) deposit/withdraw for legacy EC wallets** (docs/ethereum.md,
  docs/assets-deposit-withdraw.md). The wallet's EC key is used directly as the
  Ethereum key (vmproject parity): address = `0x` + keccak256(uncompressed
  pubkey)[12..], EIP-55 display. PQ keys have no secp256k1 point, so the
  Ethereum screen gates on `keyType === 'EC'` and points at Keys, which now
  offers "Create legacy EC wallet (Ethereum)" and "Import EC key (Ethereum)"
  (`createEcWallet`/`importEcPrivateKey` in `screens/wallet/WalletHelper.ts`).
  Signing is EIP-1559 with the chain id (never vmproject's replayable legacy
  tx), and the EC private key never leaves the device — only the signed raw
  transaction is broadcast (unlike `getBalances`, which posts the key to L0).
  Crypto uses libs already in the bundle: `secp256k1.ecdsaSign` (gives the
  recovery id) and `@noble/hashes/sha3.js` keccak.
- **`/eth` is a same-origin proxy.** `region.sh config_caddy` adds
  `handle_path /eth` **and** `handle_path /eth/*` → `$ETH_RPC_URL`
  (`region.conf` default `https://ethereum-rpc.publicnode.com`, override with the
  env, or `deploy/env/.env.eth.<region>`); native builds use
  `https://wallet.bigt.ai/eth`. No provider key in the bundle. Both matchers are
  needed and both must use `handle_path`: the app POSTs to the bare `/eth`, which
  `handle_path /eth/*` does not match, and a plain `handle /eth` leaves the
  `/eth` prefix on the upstream path (publicnode answers
  `{"error":{"code":-32001,"message":"Resource not found"}}`). `/ethereum` is the
  SPA route, so `/eth*` must not be used. The Caddy `reverse_proxy` sets
  `header_up Host <provider host>` — public endpoints reject a foreign Host.
- **Testing without a chain**: `e2e/eth-rpc-mock.mjs` (deterministic balances/
  fees/receipts, captures the raw tx) + `e2e/playwright/tests/ethereum.spec.ts`
  inject a plain EC wallet (`0x4c08…` → `0x2c7536E3…`) and drive deposit +
  withdraw. Unit tests: `expo-app/sources/lib/eth/__tests__/*` (address vectors,
  EIP-55, RLP vectors, type-2 sign/recover/low-S, ERC-20 ABI, EIP-681, units).
- **Ethereum history + gas presets.** Deposit history is
  `getIncomingTokenTransfers` (ERC-20 `Transfer` logs only): a bounded
  `eth_getLogs` scan of the last ~50k blocks in 2k chunks, 4 calls in flight,
  because public RPCs cap the range and the wallet has no indexer yet. Native
  ETH deposits are **not** discoverable this way (they need a block indexer), so
  the "Deposits" card says tokens only. Fees have Binance-style
  slow/standard/fast presets (priority ×0.8/1/1.5, maxFee keeps the 2× base
  headroom). Both are covered by the mock + spec.
- **Ethereum test layers.** `sources/lib/eth/__tests__/*` = unit (vectors,
  EIP-55, RLP, sign→recover, low-S, ABI, EIP-681, units);
  `e2e/playwright/tests/ethereum.spec.ts` = 7 browser specs against
  `e2e/eth-rpc-mock.mjs` (no chain, no funds; picked up by e2etest.sh's
  final `--grep-invert` run); `sources/lib/eth/__tests__/integration.test.ts` =
  **real EVM**, run by `./e2e/eth-integration.sh` (anvil in docker; the image's
  entrypoint is `/bin/sh -c`, so pass `--entrypoint anvil` or `--host` is
  ignored; funds via `anvil_setBalance`, token from
  `e2e/fixtures/eth-test-token.bin` compiled with `solc`). It is skipped unless
  `ETH_INTEGRATION_RPC` is set, so plain `vitest run sources/lib` stays offline.
  `e2e/playwright/tests/ethereum-prod.spec.ts` is a read-only smoke against a
  deployed URL, skipped unless `ETH_PROD=1`.
- **Native ETH deposits use an address index.** A JSON-RPC node cannot list an
  address's native transfers, so `getIncomingDeposits` merges
  `getIncomingNativeTransfers` (Blockscout v2 `/addresses/<addr>/transactions?filter=to`
  through the same-origin `/ethindex` proxy, default
  `https://eth.blockscout.com/api/v2`) with the ERC-20 `eth_getLogs` scan.
  `region.conf` has `ETH_INDEX_URL`; the per-device override is
  `eth.settings.indexUrl`. Pitfall: index `to.hash` is 0x-prefixed while
  `requireAddress` output is not — compare with `stripHexPrefix` on both sides
  (the first version silently dropped every native row). The "Deposits" card
  now lists native + tokens; a missing index degrades to token rows only
  (`Promise.allSettled`).
- **Sidebar:** the Ethereum entry lives in the NETWORK group (first item, right
  under the heading), not under HOME.
- **Deposit page (exchange style).** `/deposit` (sidebar TRADE, below
  Portfolio) is Select Asset -> Select Network -> Deposit Address for the
  Ethereum-USDT -> L1-order-USDT bridge. `lib/depositAssets.ts` is the asset
  registry; `services/ethBridge.ts` holds `eth.bridge` settings
  (`apiUrl`/`issuerAddress`/`minUsdt`, Settings -> Ethereum) and the issuer
  contract `GET /deposit-address?account=` / `GET /deposits?account=`. With no
  API it shows a single static issuer address (vmproject's
  `BinanceETHPayADDRESS` model). "Pay from this wallet" reuses
  `sendTokenTransfer`; locally-sent rows merge with issuer-reported ones so a
  pending deposit is not lost when the API is empty. The credit leg needs the
  issuer's L1 key, so it is not in the app. e2e: `ethereum.spec.ts` "USDT
  deposit (exchange style)" (mock serves the issuer API; asserts per-user
  address, min rejection, and the ERC-20 transfer payload).
- **Withdraw page (exchange style).** `/withdraw` (sidebar TRADE, below
  Deposit; the Deposit page's Withdraw tab links here) is Select Asset -> Select
  Network -> address/amount/fee/review. Assets come from `assetsOf(chain)` and
  balances from `loadBalances`; it reuses `prepare*/send*Transfer` and
  `waitForReceipt` from `services/eth.ts`. Native shows the total debit
  (amount + max fee), tokens show the fee in the native coin. The builder
  already rejects sending to your own address, so no fee estimate appears in
  that case — the spec submits directly and asserts `eth.errSelf`. e2e:
  "Withdraw (exchange style)" specs (ERC-20 payload + own-address rejection).
- **Dual-key wallets (PQ + EC) and multi-key spend.** New wallets are created
  with a **PQ key (role `bigt-ai`)** and an **EC key (role `ethereum`)**;
  `SerializedWallet.keys[]` carries both and `WalletHelper` keeps
  `wallet` = the primary (Bigt-Ai) key plus `keys[]` = all keys. Roles live in
  `lib/walletKeys.ts` (`allKeys`, `bigtAiKey`, `ethereumKey`, `withKey`,
  `needsEthereumKey`, `needsPostQuantumKey`, `signingKeys`); the EVM screens sign
  with `ethereumKey(wallet)` so a PQ-primary wallet works, and Keys lists every
  key (0x address for the EC key) with **Add Ethereum key** / **Add
  post-quantum key** actions (`handleAddKey` re-encrypts the file with the same
  password, or rewrites the plain JSON). `storeEncryptedWallet` now refreshes
  the in-memory wallet for a password-less (plain) rewrite — without that the
  key list stayed stale after adding a key.
  `payOnLayer0` takes `keys: SigningKey[]`, fetches UTXOs per key, signs each
  input with its owner (change to the first input's owner) and the BIG fee tx
  selects across keys too; the Payment screen uses
  `httpService.getBalancesForKeys(keys)` (merged by token) and passes
  `signingKeys(wallet)`, as does P2P escrow funding. Legacy EC-only wallets keep
  their EC key for both roles, so existing funds stay spendable; the Balance
  screen still queries the primary address only (L1 sends stay on the primary
  key).
- **`/ethereum` is the overview; Deposit/Withdraw are the dedicated pages.**
  The screen keeps the account, balances, token list and deposit history; its
  per-asset buttons push `/deposit?coin=<sym>&network=ethereum` and
  `/withdraw?symbol=<sym>`, and both pages preselect that asset (the withdraw
  page opens the form directly — so it now loads balances on mount, not only on
  the asset step). The inline deposit sheet and withdraw form were removed from
  `/ethereum` to avoid two divergent implementations. `DEPOSIT_ASSETS` has a
  **direct** network (`direct: true`) for assets with no bridge: native ETH
  shows the wallet's own address + QR with no issuer, while USDT uses the
  issuer/API flow. The prod smoke and the Ethereum specs follow this wiring.
- **Withdraw address book + persistent history.** Both live in the device KV
  (`eth.savedAddresses`, `eth.withdrawals`) via `services/withdrawLocal.ts`,
  with the pure list logic in `lib/withdrawLocal.ts` (unit-tested: dedupe,
  relabel, caps of 50, status update, defensive JSON parse). Saved addresses
  are EIP-55 validated by `requireAddress` before storing and show as chips
  under the recipient field (tap to fill, × to delete); a withdrawal is
  upserted as `pending` and `track()` rewrites its status. Pending rows are
  re-checked once on mount (`getTransactionReceipt`), so a send that confirmed
  while the app was closed resolves itself. History survives reloads now
  (previously component state only) and has a Clear action.
- **Wallet backup export.** Keys has a "Back up wallet file" action
  (`handleExportWallet`) for the CURRENT wallet: it re-encrypts the decrypted
  file with the wallet password (or writes the plain JSON for a plain wallet)
  and saves it through the same browser-picker/anchor or native FileSystem +
  share path as wallet creation (`saveWalletFileToDevice`). This is essential
  after **Add key**: the address changes and the only copy of the new key would
  otherwise live in device storage — a new phone importing the OLD file would
  not have it. The exported file carries every key (`keys[]`), so Load from File
  on the new device restores all addresses. The e2e test adds an EC key to a
  PQ-only wallet, downloads the file, and asserts it contains both keys.

## Notes as of 2026-11-21

- **Per-user (Binance-style) EVM deposit addresses in the issuer.** The USDT
  rail's `ASSETS_JSON` now takes `depositAddressMode: "static" | "per-user"`.
  `per-user` derives a BIP32 address per L1 account from `DEPOSIT_XPUB`
  (`DEPOSIT_XPUB_PATH`, default `0`), stores it in `deposit_addresses`
  (unique account; globally unique address/index) and makes the **destination
  address** the attribution key — an ERC-20 transfer has no memo, so a shared
  address cannot tell users apart when the sender is an exchange hot wallet.
  `static` keeps the
  shared `custodyAddress` + `mapAccount(from)` model. `/deposit-address` and
  `/deposits` (the `/deposit` page contract) are implemented on the service;
  per-user without an xpub fails closed (503) rather than silently returning a
  shared address. Sweeping is a separate `cli sweep` command: it plans by
  default, skips `omnibus`/`zero`/`below-min`/`no-gas`, and goes live only with
  `ALLOW_LIVE_SWEEP=1` + `DEPOSIT_XPRV` (verifies the key controls the address
  before signing; it does not fund gas). `serve` is now default-deny outside
  Test (`AUTH_MODE=bearer` + `API_TOKEN`, or account-bound `AUTH_MODE=hmac` +
  `API_HMAC_SECRET`; `off` refuses to start on Mainnet). The deposit page sends
  `EXPO_PUBLIC_ISSUER_API_TOKEN` as a bearer for `/deposit-address` and
  `/deposits`. The executor claims
  with `FOR UPDATE SKIP LOCKED` and re-verifies a chain `deposit` against
  `eth_getTransactionReceipt` + `finalized` before minting — a DB row alone is
  not proof. Keys can stay outside the service: `L1_SIGNER=command` +
  `L1_MINT_COMMAND`, `SWEEP_SIGN_COMMAND` (HSM/MPC stdin/stdout protocol) and
  `TREASURY_RELEASE_COMMAND` behind `ALLOW_LIVE_TREASURY=1`; local key/xprv
  remain the Testnet/small-float path. Redemptions need a signed intent:
  `/redeem-intents` verifies an L1-key (PQ/EC) signature over
  `{domain, network, assetId, account, amountRaw, destination, nonce, expiry}`,
  stores the nonce/hash, debits the balance and sets `operations.destination`;
  `executeRelease` refuses a release without it, and the unsigned
  `/redeem-requests` plus observed L1 transfers fail closed. The `/deposit`
  USDT page has a **Redeem to Ethereum** card (`services/redeemIntent.ts`,
  signed with the wallet's Bigt-Ai key) that posts the intent. `deposit.tsx`
  now sends the **L1** account to `/deposit-address`
  (it used the EVM account, while `/deposits` already used the L1 one);
  `ethereum.spec.ts` asserts the query and the posted redeem proof. Tests:
  `services/asset-issuer` 140 passing; `expo-app` 406 passing / 2 skipped.
  Runbook: `docs/usdt-issuer-deposit-withdraw.md`; key risks:
  `docs/issuer-key-risk-review.md`; signer protocol:
  `docs/issuer-hsm-adapter.md`; intent format: `docs/redeem-intent.md`.

## Notes as of 2026-11-23

- **The asset issuer is in the release train.** `deploy/deploy.sh` now pins a
  third image, `wallet-asset-issuer:vX.Y.Z` (`deploy/tag.sh` builds/pushes it or
  saves `deploy/.image/wallet-asset-issuer.latest.tar`), and updates the shared
  stack via `deploy/region.sh issuer <region>` on
  `region.conf ASSET_ISSUER_REGION` (default `APEX_REGION`) — the same singleton
  model as the P2P engine. Config/secrets live in the gitignored
  `deploy/env/.env.issuer.<region>` (template: `deploy/env.issuer.example`); the
  release is skipped with a warning when it is absent, so a web/P2P-only fleet
  still ships. The region Caddy vhosts route `/issuer/*` to the issuer
  (`handle_path` on the host region, `handle` elsewhere, like `/p2p/*`), so the
  app's base URL can be `/issuer`.
- **An existing issuer DB self-migrates before the new image starts.**
  `docker-entrypoint-initdb.d` only runs on a fresh volume, so `region.sh issuer`
  brings up `db`, waits for `pg_isready`, re-applies the idempotent
  `services/asset-issuer/schema.sql` and only then starts the image — a new
  `deposit_addresses`/redeem table can never be missing behind a running service.
  `region.sh destroy` uses `docker compose down` (never `-v`): the
  `asset-issuer-db` volume is the ledger.
- **Still separate on purpose.** The issuer is not merged into the P2P engine:
  the engine holds a rebuildable chain projection and is the exposed
  write-path, while the issuer holds a non-rebuildable reserve ledger and
  custody-adjacent keys. Share a Postgres *cluster* (separate databases/roles)
  if ops needs one host, not the process.
- **The current deploy did not ship `bad129c`'s issuer code until this change.**
  Policy v1.0.158 (tagged before this commit) contains only web + p2p-engine
  images; run the next release (or `./deploy/region.sh issuer <region>` with the
  secrets file) to get the issuer onto the VM.

## Notes as of 2026-11-24

- **Wallet-file save works in the Android app (it saved nothing before).** The
  shipped app is a Capacitor WebView, where `showSaveFilePicker` does not exist
  and an `<a download>` click is a silent no-op — the shell installs no
  `DownloadListener` — so "Back up wallet file" produced no file on the phone
  (the browser e2e passed because Playwright handles the download). Saves now
  go through a native `WalletFile` plugin (`webapp/native/walletfile`, copied by
  `patch-android.mjs`, registered in `MainActivity`): MediaStore Downloads
  (`Download/Wallet/<name>.json`, visible to file managers) on API 29+, the
  app's external documents dir below it, then the share sheet for the
  `content://` uri. The React-Native branch also had to move to
  `expo-file-system/legacy`: since SDK 54 the default `expo-file-system` export
  is the new `File`/`Directory` API and has no `documentDirectory` /
  `writeAsStringAsync`, so the old code threw "Documents directory not
  available". One dispatcher for all three runtimes lives in
  `services/walletFile.ts` (Capacitor → native plugin, browser → picker/anchor,
  RN → legacy documents dir + share). Tests: `services/__tests__/walletFile.test.ts`
  (all three branches) and
  `e2e/playwright/tests/wallet-file-save.spec.ts` (picker path writes the JSON).

## Notes as of 2026-11-25

- **Redemption needs the L1 return, not just a signature (security fix).** The
  signed intent only proved *who chose the destination*: the issuer paid out
  against its own holder-balance row (`services/asset-issuer/src/server.ts`),
  so after a spot trade the seller kept the credit while the buyer held the
  tokens — the seller could redeem and drain the reserve without retiring any
  supply. The intent is now **v2** (`bigt-ai-wallet-redeem-v2`) and carries
  `l1TxHash`; `/redeem-intents` refuses unless that transaction has a confirmed
  L1 output of the **exact** token and amount to the asset's
  `redemptionAddress` (`BigtAiRedemptionVerifier`). The operation's
  `(chain, txHash, logIndex)` is unique, so one L1 return backs one release, and
  the executor re-verifies it at settlement. The holder balance is bookkeeping
  (debited when it covers the amount) — a buyer who acquired the token
  on-market can redeem because the L1 return is what is exchanged.
  `BigtAiRedemptionSource` (blind scan) is no longer wired into the pass: it
  would consume the chain reference and create destination-less withdrawals.
  Wallet: `/deposit` → USDT → Redeem now sends `payOnLayer1` to the published
  `redemptionAddress` (from `/assets`) and retries the same intent while the
  server answers `409 {retryable}`; a `redeem-funding-tx` field accepts a hash
  when the tokens were sent elsewhere or a retry is needed. Tests:
  `services/asset-issuer/test/{intent,server,executor,l1,store}.test.ts`,
  `expo-app/sources/services/__tests__/redeemIntent.test.ts`, the
  `ethereum.spec.ts` USDT-deposit spec.
- **Minting has its own operator credential.** `EXPO_PUBLIC_ISSUER_API_TOKEN` is
  in the web bundle, so it could reach `POST /mint-requests` and mint against
  the pooled reserve. The route now requires `MINT_API_TOKEN`
  (`x-mint-token`) and answers `403` when it is unset. The wallet bearer still
  serves `/deposit-address` and `/deposits`.
- **The deposit scan cursor is persisted (`scan_cursors`).** Each pass used to
  read one fixed `FROM_BLOCK … +2000` window, so deposits after startup were
  never seen. `runPass` now catches up to `finalized` in `depositWindow` windows
  and advances the cursor only after a window commits; `FROM_BLOCK` seeds a
  chain's cursor on first sight. The reserve credit and the deposit operation
  are one store transaction (`Store.creditDeposit`), so a crash between them can
  no longer double-credit.
- **Redemption, settlements and payouts are atomic/idempotent.**
  `Store.putRedeemRequest` commits the nonce, the intent hash, the L1 ref, the
  operation and the optional balance debit in one transaction (a worker cannot
  claim a release before its debit). `Store.settleOperation` applies the
  supply/balance effect and the `completed` status under one row lock. The
  executor writes `operations.payout_ref` **before** settling and skips the
  signer when it is already set, so a requeue after a crash settles without
  paying twice. HSM/MPC commands now receive `operationId` and must dedupe on
  it (`docs/issuer-hsm-adapter.md`); the `treasury-release` payload also carries
  the verified `destination` (the doc had said the command resolves it itself).
- **Spot availability comes from the signing key only.** `trade.tsx` summed
  every key's L1 balance (`getBalancesForKeysOn`) while `orderOnLayer1` spends
  only the primary key's UTXOs, so a dual-key wallet could show funds an order
  could not use; it now queries the primary key (`getBalancesOn`).
- **The withdraw review's fee is binding.** `sendNativeTransfer` /
  `sendTokenTransfer` accept `maxFeeWei` and throw
  `FeeExceedsApprovalError` when a fresh estimate exceeds the fee shown on the
  confirm sheet; `/withdraw` re-previews and asks for confirmation again
  instead of broadcasting at a higher fee.

## Notes as of 2026-11-25 (redemption/trading review fixes)

- **A redemption return is bound to the signing account.** The verifier now
  requires the L1 payment output to carry
  `wallet-redeem:v1:<assetId>:<amountRaw>:<account>` as its memo
  (`redemptionMemo` in `services/asset-issuer/src/l1.ts` and
  `expo-app/sources/services/redeemFunding.ts`, pinned by tests on both sides).
  A transfer from another account, or one without the memo, cannot authorize a
  release. The wallet sends the memo automatically and shows it for manual
  senders. Existing transfers without a memo must be re-sent.
- **The stored redeem ref is the verifier's canonical outpoint.** The matcher
  returns the lower-case/no-`0x` hash and the real output index; the server
  stores exactly that (not the client spelling or a hardcoded index 0), and the
  executor re-checks the index. `schema.sql` normalizes pre-existing redeem refs
  and warns if two rows already share one return.
- **Pending funding survives a reload.** The wallet persists
  `{txHash, account, assetId, amountRaw, memo}` under `redeem.pendingFunding`
  and reuses it only for the same account/asset/amount
  (`services/redeemFunding.ts`), so a rejected request or reload cannot send a
  second L1 payment.
- **The deposit page names the asset and the canonical token.** `/deposit-address`
  and `/deposits` are queried with `assetId=usdt`; `/assets` now publishes
  `l1TokenId`, and the redeem card matches that exact token id in the L1
  balances (name matching is only a fallback for older issuers). This prevents
  sending a same-named token the issuer does not accept.
- **`parseUnits` rejects commas.** `1,5` in a comma-decimal locale used to be
  stripped to `15`; it now fails validation and must be retyped as `1.5`.
- **Mint capacity is reserved before the signer, and minting is two-phase.**
  `mint_reservations` (new table) holds headroom per operation, counted with
  `supply_raw` against the reserve and the asset caps; the executor reserves,
  then signs, then settles (which consumes the row). `L1Minter` is split into
  `issue` (reissue → `operations.issuance_ref`) and `pay` (drain signatures →
  pay → `payout_ref`), so a failed payment retries without reissuing. Before
  `issue` the executor writes the sentinel `issuance_ref = 'attempted'`; an
  ordinary `requeue` of a mint in that state is **refused** (the chain may
  already hold the issuance) and only `{ force: true }` after reconciliation is
  allowed. The command signer's protocol is `l1-mint-issue` / `l1-mint-pay`
  (docs/issuer-hsm-adapter.md); both dedupe on `operationId`.
- **Spot prices use the quote token's decimals everywhere.** `trade.tsx`,
  `TokenOrderScreen` and `HomeScreen` encode/display the raw price at
  `quote.decimals + orderPriceShift` (Java `Wallet.getPrice` formats the ticker
  with `base.getDecimals() + shift`, `Wallet.java:1868-1872`); the quantity and
  the settlement divisor use the traded token's decimals. `orderPriceDecimals`
  pins it. `orderRawEncodable` rejects any raw price/quantity/total above
  `Number.MAX_SAFE_INTEGER` **before approval**, because the SDK still converts
  order longs through a JS `number` (follow-up: make those bigint end to end).
  Deep links resolve the traded token's decimals before selecting it.
- **Settlement uses the exact stored redeem outpoint.** `runPass` uses
  `Pipeline.verifyRedemptionExact` (the verifier's `verify`, which compares
  `txHash` + `logIndex`), not the intake `check` that only reports a matching
  transaction. A schema collision on canonical redeem refs now **fails the
  migration** instead of warning. Historical rows at index 0 cannot be repaired
  from the hash; `/health` reports `legacyRedeemRefs` (unsettled) so they are
  audited.
- **Pending redemption funding is per outpoint.** `redeem.pendingFunding` stores
  a list (50 max) keyed by outpoint and the UI lists each pending return so the
  user can pick one; distinct returns for the same amount are all kept, a
  success clears only the accepted return, and resuming is checked before
  requiring a spendable balance. A new payment requires the issuer's canonical
  `l1TokenId` (no name fallback) and shows the exact L1 transfer in the
  confirmation sheet.

## Notes as of 2026-11-26 (stablecoin review: issuer + deposit/withdraw + spot)

A review of the USDT rail found seven handoff faults; each is now fixed and
covered by tests.

- **The deployment had no settlement worker.** `compose.asset-issuer.yml` started
  only Postgres and `main.js` (HTTP), while deposits/mints/releases run in
  `cli loop` — so `/health` answered while nothing settled. The stack now ships a
  `worker` service (`node dist/cli.js loop`, shared `x-issuer-env` anchor, waits
  for the `issuer` to seed assets) with a `HEARTBEAT_FILE` healthcheck
  (`INTERVAL_MS`, `HEARTBEAT_MAX_AGE_MS`) so a wedged loop is unhealthy instead
  of invisible. `deploy/region.sh destroy` also removes `…-worker`.
- **A retried deposit could pay twice.** The local signer broadcasts before it
  can report a hash, so a timeout left the outcome unknown; requeue only guarded
  *issuance*. `payout_attempted_at` (new `operations` column) is written before
  `l1.pay` / `treasury.release`, and `requeue` refuses while it is set without a
  `payoutRef` (reconcile, then `{force:true}`). Tests: `executor.test.ts` mint and
  release cases.
- **Static EVM deposits credited a payable-less account.** The scanner used the
  Ethereum sender (`0x…`) as the L1 account, so a real shared-address deposit
  issued supply and then failed at `pay` (`Address.fromBase58`). `mapAccount` now
  defaults to `undefined` (skip, never guess) and `/deposit-address` answers 503
  for `static` + `depositKind: "evm"` with an actionable message;
  `expo-app` surfaces that message (`ethBridge.getDepositAddress` parses
  `{error}`). Per-user addresses are the only EVM mode. Tests:
  `chain.evm.test.ts`, `server.test.ts`, `ethBridge.test.ts`.
- **Redemption could take the user's L1 return and then 503.** Verification
  needed `L1_ISSUER_KEY`, but the documented production path is
  `L1_SIGNER=command`; the wallet funds the return *before* submitting the
  intent. `src/l1.read.ts` now verifies from the redemption address's **pubkey
  hash** (base58check-decoded) via the node's public `POST /getOutputs`, parsing
  rows with the SDK's `UTXO.fromJSONObject` — no key, same fields as the old
  path. `main.ts`/`cli.ts` fall back to it, and `/assets` publishes
  `redemptionAddress` **only when** a verifier is wired. Tests:
  `l1.read.test.ts` (hash/checksum, mapping, end-to-end verify), `server.test.ts`.
- **Spot could select an impostor "USDT".** Quotes were resolved by symbol
  (L0 first); redemption demands the issuer's canonical `l1TokenId`, so a
  same-named token could be traded into but never redeemed.
  `expo-app/sources/lib/issuerQuote.ts` binds issuer-backed symbols to that exact
  id with **no** name fallback (unlisted ⇒ market omitted), used by `trade.tsx`
  and `HomeScreen`; `httpService.findExchangeTokenById` is the exact lookup.
  Tests: `lib/__tests__/issuerQuote.test.ts`.
- **`POST /transfers` accepted unsettleable, unowned work.** It debited
  available→pending before enqueueing (two writes; the shipped pipeline has no
  transfer executor, so the debit stranded) and a shared `bearer` could debit any
  account. The route is now 501 unless `transfersEnabled` (no executor, no
  route), 403 for `AUTH_MODE=bearer`, and uses `Store.putTransfer` — one
  transaction that locks the holder row, debits and inserts the operation
  (Memory + Pg). Tests: `store.test.ts`, `server.test.ts`.
- **Deposit "Pay from this wallet" bypassed the fee approval.** It confirmed only
  amount/recipient. It now estimates the transfer fee up front (`prepareTokenTransfer`),
  shows it on the card and the confirm sheet, and binds `maxFeeWei` at broadcast;
  `FeeExceedsApprovalError` re-estimates and asks again.

A second review of that work found seven more gaps, also fixed:

- **Report-only deployments could sign through the HSM command.** `L1_SIGNER=command`
  is constructed independently of `ALLOW_LIVE_L1`, and the new worker runs
  unattended. `buildPipeline` now requires `live` for minting in *both* modes,
  and the executor claims only executable kinds (`claimPending(limit, { kinds })`),
  so gated work stays `pending` instead of failing. Same for releases: only a
  live treasury makes them claimable.
- **Redemption readiness was verification-only.** With `L1_URL` + a redemption
  address the API published the address even with no treasury release, so the
  wallet funded a return the worker could only fail. `/assets` now publishes it
  only when `verifyRedemption && redemptionReady`, and `/redeem-intents` answers
  503 (before any debit) when `TREASURY_RELEASE_COMMAND`/`ALLOW_LIVE_TREASURY`
  are not set.
- **Spot still fell back to a same-named token during an issuer outage.** An
  unreachable `/assets` (or a row without `l1TokenId`) used to fall through to
  name lookup. `ISSUER_BACKED_SYMBOLS` (`USDT`, the only redeemable asset) now
  resolves strictly by canonical id: unreachable/unlisted ⇒ the market is
  omitted. Name lookup remains for non-issuer quotes (CNY).
- **The wallet still offered a static deposit address.** `getDepositAddress`
  returned the device's `EXPO_PUBLIC_ISSUER_DEPOSIT_ADDRESS` when no API was
  configured, which the scanner now skips — a QR that loses USDT. It returns
  `null` instead (and for an API response without an address), the Settings input
  is gone (`issuerAddress` is kept only so old configs parse), and
  `isBridgeConfigured` requires the API.
- **The fee was approved but not always shown.** Deposit supplied it only as
  `confirmTx` subtitle text, which the WebAuthn path never renders. The card now
  has a live fee estimate (`deposit-fee`, `prepareTokenTransfer`), Submit stays
  disabled until it exists, and the sheet repeats amount/destination/ceiling.
- **A failing pass still looked healthy.** The heartbeat was written in `finally`,
  so a dead RPC kept the worker green. It is now `{ at, ok }` and the compose
  healthcheck requires `ok === true`; loop passes are serialized.
- **A hard restart stranded claimed operations.** `claimPending` now records
  `updated_at`, and `recoverStaleClaims` (run at the start of each pass,
  `STALE_CLAIM_MS`) returns untouched claims to `pending` and flags claims that
  may already have signed (`failed`, reconcile before requeue).

A third review closed the race those two fixes opened, plus four narrower gaps:

- **Recovery could duplicate a mint/payout.** A batch is claimed in one statement
  and executed row by row, so a slow row could let another worker reclaim the
  untouched tail while the first worker still held it. `attempts` is now the
  ownership generation: `Store.renewClaim(id, attempts)` extends the lease and
  the executor renews before touching each row and before **every** signer call,
  aborting with `ClaimLostError` (counted as `skipped`, no write) when it lost
  ownership. `store.test.ts`, `executor.test.ts` (a `renewClaim:false` store),
  `pg-smoke.ts`.
- **A recorded payout was treated as ambiguous.** Recovery flagged any row with
  `payout_ref`, stranding a payment whose hash proves the signer already ran.
  `isAmbiguousClaim` now excludes rows with a payout: they return to `pending`
  and the executor resumes at settlement (`executeMint`/`executeRelease` skip
  the signer; the transfer branch gained the same guard so a distributor
  transfer is not paid twice). Tests cover all three kinds.
- **The wallet could fund a redemption after releases were paused.** `/assets`
  is now re-read immediately before a **new** L1 funding payment
  (`lib/redeemReadiness.ts`): a withdrawn address or changed `l1TokenId` refuses
  with the existing messages; resuming an already-sent return is untouched.
  `redeemReadiness.test.ts`.
- **Spot and redemption could still disagree on the token.** `canonicalTokenId`
  resolves by the stable asset id first and refuses an ambiguous symbol, so a
  same-named row cannot win by catalog order; `deposit.tsx` takes the address and
  id from the same row. Tests cover both orderings.
- **The worker looked healthy while payouts failed.** `nextLoopHealth` keeps a
  settlement failure unresolved across idle passes and clears it only when a
  pass settles work (a solvency breach is always unhealthy); the heartbeat
  carries `ok/failed/breaches`. `cli.test.ts` covers the transitions.
- **Ineligible work was still claimable.** `mintingEnabled` now also requires a
  real signer (`L1_SIGNER=local` without a wallet no longer counts),
  `transfer` is claimed only with a distributor executor, and `kinds: []` means
  "claim nothing" instead of "claim all".

Docs updated: `docs/usdt-issuer-deposit-withdraw.md` (worker, static refusal,
keyless verification, payout/transfer rules), `docs/issuer-hsm-adapter.md`,
`docs/assets-deposit-withdraw.md`, `services/asset-issuer/README.md`,
`deploy/env.issuer.example`.

### Fourth review: retry ownership, finality snapshots, settlement-only rows

- **A requeue could clobber a live claim.** `requeue()` read the row, checked it,
  then wrote the whole snapshot back through the unconditional upsert — so two
  operator retries, or a retry racing a claim, could reset `attempts` and erase
  the signer-attempt marker. It is now `Store.requeueOperation`, a single
  conditional `failed → pending` write that preserves the generation and every
  signer reference. Tests: `store.test.ts`, `pg-smoke.ts`.
- **The conditional SQL needed `IS NOT DISTINCT FROM`.** `issuance_ref =
  'attempted'` is NULL on an untouched row, and `false OR NULL` leaves the whole
  predicate NULL, so the requeue matched nothing (caught by `pg-smoke`, not the
  memory store). Also hardened the identical expression in
  `recoverStaleClaims`.
- **A lagging finality read could drop a deposit.** The scan took a pass-level
  head, then asked the RPC per observation; a lagging replica on the second call
  marked the deposit `deferred` while the caller advanced the cursor past it. The
  watcher now takes one `finalizedBlock` snapshot per window, and a window with
  any deferred work stops the cursor advance so it is replayed. Test:
  `cli.test.ts` "records a deposit even when a second finality read lags".
- **A recorded payout needed signing to settle.** `runOnce` checked signer
  eligibility and re-verified the funding before reaching the skip-signing
  branch, so a restart after the payout hash was persisted could strand it (or
  fail once the funding output was swept). Recorded-payout rows are now claimed
  regardless of kind (`includeRecordedPayouts`) and skip verification; a
  fully-disabled deployment still settles them.
- **Approval could outlive its readiness check.** The wallet re-read `/assets`
  before `confirmTx`, then funded from the cached address after the sheet closed.
  It re-checks token id **and** address immediately before paying
  (`checkRedeemReadiness({ expectedAddress })`), refusing a rotate/pause that
  happened during authentication. Tests: `redeemReadiness.test.ts`.

### Fifth review: blank references, settlement-only coupling, scanner isolation

- **A blank `payout_ref` could sign in report-only mode.** PostgreSQL counted
  `payout_ref IS NOT NULL` as settlement-only work, but the row decoder dropped
  the empty string, so the executor saw an *unpaid* operation and — with a
  command signer configured — could call `issue`/`pay` under `ALLOW_LIVE_L1=0`.
  "Recorded" now means non-blank everywhere (`hasRecordedPayout`), the claim and
  requeue SQL use `btrim(...) <> ''`, `schema.sql` normalizes existing blanks to
  NULL, and the executor hands back any row whose kind this deployment cannot
  execute instead of signing it. Tests: `store.test.ts`, `executor.test.ts`,
  `pg-smoke.ts`.
- **Settlement-only work still read current configuration.** A paid `transfer`
  failed for lack of a distributor executor, and a paid mint/release failed once
  its asset was disabled or removed. Those checks now apply only to the signer
  path, and settlement uses a minimal asset stub, so a restart after the payout
  always finishes the ledger write.
- **A scanner outage blocked unrelated settlement.** `runPass` awaited the whole
  deposit scan before recovering claims or settling, so a failing RPC could keep
  a paid operation open indefinitely. The scan is now isolated: failures surface
  as `scanError` in the summary and heartbeat (worker unhealthy) while recovery,
  settlement and attestation still run, and the cursor stays put.

### Sixth review: legacy evidence, one notion of "paid", outage isolation

- **The blank-reference migration erased the ambiguity.** Nulling an unsettled
  blank `payout_ref` made a row that may have been paid look unpaid (and, on
  legacy rows, `payout_attempted_at` was null too). The migration now quarantines
  first — `status='failed'`, a reconcile message, `payout_attempted_at` set — and
  only then nulls the reference; it is idempotent because it matches a *non-null*
  blank. Verified against PostgreSQL 16 with a pre-existing row and a triple
  schema re-apply.
- **The executor still used raw-truthiness as "paid".** Dispatch classified with
  `hasRecordedPayout`, but the mint/release/transfer paths tested `!payoutRef`, so
  a whitespace reference settled a mint and credited the holder with no signer
  (`completed: 1`, reproduced locally). All three now use `hasRecordedPayout`, and
  a blank reference is quarantined at dispatch — never signed, never settled.
  Tests: `executor.test.ts` (signing enabled), `store.test.ts`, `pg-smoke.ts`.
- **A scan outage failed queued deposits.** Unpaid deposits depend on the same RPC
  for receipt verification, so catching `scanError` and then executing them
  produced spurious `failed` rows. `runOnce` now takes `deferDeposits` (set from
  `scanError`) and hands unpaid deposits back to `pending` while recorded payouts
  still settle in the same pass.
- **`cli once` reported success on a failed scan.** It now settles what it can and
  then exits 1 (`passNeedsAttention`: scan error, failed operation, breach or
  unresolved receipt) — verified locally, exit code 1 with `scanError`.

### Seventh review: empty references, claim-time deferral, stalled RPC

- **The empty string slipped past the blank-reference quarantine.** The guard was
  `!!payoutRef`, so `''` (falsy) fell through and the executor signed a pending
  mint again — reproduced with mocked signers: two calls, `completed: 1`. The
  check is now `payoutRef !== undefined`, and the regression loops over `''`,
  `' '`, `'\t'` and `'\n'`, asserting no signer call and no credit for each.
- **Deferred deposits starved recorded payouts.** `deferDeposits` returned
  deposits to `pending` *after* the batch was claimed, so 50 older unpaid deposits
  filled every pass and a newer paid row never ran (reproduced: two passes,
  `skipped: 50, completed: 0`). Deferral is now part of the claim query
  (`deferDeposits` in `ClaimOptions`, SQL `$5`), so paid rows and independent
  releases are claimed first. Verified against PostgreSQL 16 and in `runOnce`.
- **A stalled RPC could still block the pass.** `scanError` only helps when the
  request throws, and the EVM client had no request deadline. `ETH_RPC_TIMEOUT_MS`
  (default 15 s) aborts the request and body read; test: a server that sends
  headers and never finishes the body.
- **A recorded release re-derived the external amount.** Destination validation
  and `fromL1Amount` ran before the paid check, so a decimals change could strand
  a settled payout. Recorded releases now settle directly from the stored L1
  amount.

### Eighth review: SQL/JS disagreement on "blank", scanner budgets

- **`btrim()` strips spaces only.** The blank-reference migration and claim
  filter used `btrim(payout_ref) = ''`, while the row decoder used JavaScript
  `trim()`. A tab-only reference survived migration (`length(btrim(E'\t')) = 1`
  on PostgreSQL 16), was dropped by the decoder, and the executor signed it as
  unpaid work — reproduced with mock signers: two calls. "Usable" is
  `payout_ref COLLATE "C" ~ '[A-Za-z0-9]'` in SQL and `/[A-Za-z0-9]/` in
  TypeScript (locale-independent after the ninth review below), the
  decoder keeps the raw value so the quarantine branch sees it, and the migration
  flags tab/NBSP/punctuation-only rows. Verified end to end against PostgreSQL 16:
  migration quarantines them and `runOnce` makes **zero** signer calls.
- **Compose forwarded `ETH_RPC_URL` but not the new timeout.** The worker silently
  used the 15 s default. `ETH_RPC_TIMEOUT_MS` and the new `ETH_SCAN_BUDGET_MS` are
  both in the shared `x-issuer-env` anchor now.
- **Scanning could still starve settlement for a whole backfill.** Per-request
  deadlines do not bound 200 windows of slow-but-successful calls.
  `ETH_SCAN_BUDGET_MS` (default 60 s) stops the scan, settles what is queued, and
  resumes from the persisted cursor; `scanBudgetExceeded` marks the truncation.
  Test: a provider taking 20 ms per window with a 1 ms budget still settles a
  recorded payout in the same pass.

### Ninth review: receipt validation, locale-independent "usable", bounded windows

- **An unusable signer response could complete a payout.** Both `recordPayout`
  implementations only rejected `trim()`-empty strings, so a mock mint-payment
  signer returning `'---'` completed the row, credited the holder and stored
  `'---'` — for which `hasRecordedPayout` is false. Both stores now apply the
  shared `hasRecordedPayout` rule **before** journalling the receipt or writing
  the reference, so the executor fails the row with no ledger effect; the signer
  attempt leaves `payout_attempted_at`, so an ordinary requeue refuses and
  reconciliation is required. Regressions: `executor.test.ts` (mock `'---'`),
  `store.test.ts`, and `pg-smoke.ts` (both stores).
- **SQL and JS disagreed on non-ASCII letters.** Under `en_US.utf8`,
  `'é' ~ '[[:alnum:]]'` is true while JS `/[A-Za-z0-9]/` is false: the migration
  left the row alone and SQL could claim it as settlement-only work. Every
  predicate (`schema.sql` migration, claim, requeue, recovery, `recordPayout`,
  `saveOperation`) now uses `payout_ref COLLATE "C" ~ '[A-Za-z0-9]'` (and its
  negations), matching TypeScript exactly. `pg-smoke.ts` covers `'é'` in claim,
  requeue and a real schema re-apply.
- **The scan budget bounded windows, not batches.** The deadline started after
  the finalized-head read and was only checked between windows, so one window of
  100 slow `eth_getLogs` batches could delay settlement for minutes. The clock now
  starts before the head read, the deadline is forwarded into `deposits()`, each
  batch checks it and uses the remaining time as its request timeout, and a
  mid-window stop (`ScanBudgetExceededError`) leaves that window's cursor
  unchanged while settlement runs. Tests: `chain.evm.test.ts` (an aborted batch)
  and `cli.test.ts` (a slow multi-batch window with a recorded payout waiting).

### Tenth review: window progress, EVM hash format, head deadline

- **A window that could never fit the budget never progressed.** The client
  accumulated observations and discarded the partial window on a budget stop, so
  every pass rescanned the first address batches and the last batch was never
  reached. `EvmChainClient` now sorts addresses (stable batch indexes), streams
  each batch through `onObservations`, and checkpoints the next batch through
  `onBatch` only after those observations are durably recorded. The CLI stores
  the checkpoint in the new `scan_progress` table keyed by `(windowFrom,
  windowTo)` and resumes there; the block cursor still advances only when the
  whole window finishes. A real scanner error clears the checkpoint so the window
  is replayed. Test: `cli.test.ts` runs three address batches with a budget that
  fits two — pass 1 leaves `nextBatch: 2`, pass 2 records the third batch's
  deposit and advances the cursor. `pg-smoke.ts` covers the store round-trip.
- **`hasRecordedPayout` was too weak for an Ethereum receipt.** It accepts any
  string with one alphanumeric, so a treasury adapter returning `'0x'` or
  `'pending'` retired supply and reserve. `executeRelease` (and the distributor
  transfer path) now require `0x` + exactly 64 hex digits before recording the
  receipt. A malformed response leaves `payout_attempted_at` set, the ledger
  unchanged, and an ordinary requeue refused. Test: `executor.test.ts` loops
  `'0x'`, `'pending'`, a 63-digit hash and a non-hex hash.
- **The finalized-head read ignored the pass deadline.** Only `eth_getLogs` got
  the remaining budget, so a stalled head could hold settlement for the full
  default 15 s request timeout. `finalizedBlock(chain, deadline)` is threaded
  through `composeChainClient` and `runPass`; the EVM client uses it as the RPC
  timeout. A budget stop on the head is an orderly truncation (settlement still
  runs), not `scanError`. Tests: `chain.evm.test.ts` (stalled head aborts at the
  budget) and `cli.test.ts` (stalled head with a recorded payout waiting).

### Eleventh review: stored EVM refs, plan changes, head-only starvation

- **A stored malformed Ethereum reference still settled.** `hasRecordedPayout`
  accepted `'pending'`, so a restart of a pending redemption retired supply and
  reserve with no signer. `hasUsablePayout` now additionally requires
  `0x` + 64 hex for `withdrawal`/`redeem`/`transfer`; `runOnce` quarantines such
  a row (keeping `payout_ref` for reconciliation, setting
  `payout_attempted_at`), and `executeRelease` refuses it directly.
  `isAmbiguousClaim` and the PostgreSQL requeue/recovery predicates use the same
  rule, so it cannot be reopened as signable work. Tests: `executor.test.ts`
  (legacy `'pending'`, zero ledger change, zero signer calls), `store.test.ts`,
  `pg-smoke.ts`.
- **A batch checkpoint was not bound to the watch plan.** The index could point
  into a different asset/address list after a config change (remove A and B
  becomes batch zero), skipping B while the cursor advanced. The EVM client now
  builds an ordered plan of `(asset, contract, address batch)` units, hashes it
  with the batch size and stores that fingerprint in `scan_progress`
  (`plan_fingerprint`); a mismatch replays the window from batch zero. Test:
  `cli.test.ts` truncates after A with `[A, B]`, removes A, and asserts B's
  deposit is credited exactly once.
- **A head-only timeout looked healthy.** `runPass` now sets `scanHeadTimeout`
  when the finalized-head read itself hits the budget. Settlement still runs,
  but `passNeedsAttention` (and therefore `cli once`) fails and the heartbeat is
  unhealthy, so a scanner that never reads a block cannot stay green while it
  settles unrelated payouts. Test: `cli.test.ts` runs repeated stalled-head
  passes with a recorded payout and checks both the ledger write and the health
  verdict.

### Twelfth review: fixed window plan, head-outage deferral

- **Routine address allocation restarted the open window.** The fingerprint
  included every address, so allocating one deposit address between passes
  reset `startBatch` to zero; with a budget that fit two batches, address 03 was
  never reached and the cursor never moved. `scan_progress` now stores the
  open window's **serialized plan** (`plan_json`) and the scanner scans that
  exact plan on resume. New addresses are appended as extra units at the end,
  so they are still covered without shifting completed indexes; existing units
  are never renumbered. The fingerprint remains for older checkpoints that
  predate the stored plan. Test: `cli.test.ts` adds address 04/05 between passes
  and asserts the deposit in address 03 is credited exactly once.
- **A head timeout still failed unpaid deposits.** `runPass` treated the timeout
  as a health issue but only forwarded `scanError` into `deferDeposits`, so an
  unpaid deposit was claimed, its receipt verification hit the same stalled RPC,
  and it became `failed`. `deferDeposits` now also covers `scanHeadTimeout`:
  unpaid deposits stay `pending` with no verification attempt, recorded payouts
  still settle, and the heartbeat remains unhealthy. Test: `cli.test.ts` runs a
  stalled head with one unpaid and one paid deposit and a failing verifier spy.

## Notes as of 2026-11-27

- **P2P payment instructions are frozen at first issue.** `POST
  /swaps/:id/payment-instructions` read the seller's *current* profile on every
  call, so a seller editing (or deleting) their WeChat/Alipay/bank/PayPal
  details while the buyer was paying could move the destination of an in-flight
  transfer. The first call now stores `{method, rail, accountName, account,
  bankName?, qr?, amount, currency, remark, payBy, issuedAt}` in a **store-only**
  snapshot (`p2p_swap_instructions` table in pg, `instructions` collection in
  blob mode, `MemSettlementStore.swapInstructions` in memory; never anchored —
  it is PII) and every later read returns that snapshot, with or without a
  profile. Profile edits apply to swaps whose instructions are issued later.
  The freeze is **first-write-wins** (`putSwapInstructions`): memory/Postgres
  atomically (pg `ON CONFLICT DO NOTHING` + read-back), blob mode serialized per
  swap, and the route uses the *returned* snapshot for both the swap event and
  the response — so concurrent first reads converge and cannot leave the event
  and the stored destination disagreeing. A snapshot read failure is a
  retryable `503`, never a rebuild from the profile: `FsBlobStore.get` now
  returns `null` only for `ENOENT` and throws on a corrupt/torn or
  key-mismatched object (a store-only secret must not degrade to "never
  written"). A legacy `PAYMENT_PENDING` swap (issued before snapshots) is
  re-frozen only when the reference, destination **and window** are provable:
  the seller has not edited the profile since the instructions event
  (`profile.updatedAt <= issuedAt`) and the ad's anchored `payWindowSec`
  supplies the window — an env-derived window was never recorded, so otherwise
  it is `409` reconciliation required. `payBy` is now authoritative for expiry
  (manual and sweep): a shorter `SETTLEMENT_CNY_REMARK_TTL` or a restart can no
  longer expire before the deadline the buyer was shown, and an unreadable
  snapshot fails closed. One `pendingDeadline` rule drives instruction reads,
  manual expiry and the sweep: frozen `payBy`, else anchored `payWindowSec` +
  issue time, else **no deadline** (locked for reconciliation rather than
  refunding on a guessed window). A destination is never re-served past its
  window (`409`, and the wallet hides the account/QR behind an expired notice),
  including after a slow event persist. The wallet evaluates its cached panel
  against the **render-time** clock, re-renders at the deadline through a
  self-re-arming timer plus an AppState-foreground refresh, **pauses** it for an
  open dispute or refund arbitration, and refuses to present a pending
  destination whose deadline is missing/malformed (`lib/p2pInstructions.ts`,
  states `payable | expired | paused | invalid`). The instructions response
  carries the engine clock (`serverNowMs`; `serverNow` seconds stays for wire
  compatibility and is taken at the top of its second) and the client
  translates `payBy` with **elapsed time only** anchored at the request into
  **two** device deadlines: monotonic (immune to clock changes) and wall
  (advances across deep sleep, where a monotonic clock can stall). The panel
  expires when **either** passes, so neither a clock change nor suspension can
  extend the window (transit can only shorten it). Without a usable engine
  clock there is no deadline → the retry state, never an untrusted device
  clock. Suspension marks every cached destination **stale** (the monotonic
  clock may stall, the wall clock may be corrected): the account/QR is hidden
  and each pending card revalidates on resume; a failed refetch leaves the
  retry state. A response that began before the suspension is **discarded**
  (each read captures a suspension generation, and a backgrounded app rejects
  it), so a slow first fetch cannot repopulate the panel afterwards. Reads never
  **start** while backgrounded (a request spanning the suspension must not count
  as the foreground check), and the stale-card/remount trigger requires the app
  to be active. Revalidation is silent and deduped per swap, and instruction
  reads track a **per-swap** loading flag: neither a manual nor a background
  read disables signed actions (**I have paid** may be the buyer's only recourse
  just before the window closes). A card that remounts stale — an encrypted
  wallet locks on background and is unlocked later — revalidates once per
  suspension generation (`suspensionEpoch`). Invalidation clears the loading
  flag too (token-guarded), so Retry is available immediately. The read returns
  a shared result and the **caller** decides about notices: a manual Retry
  reports a failure even when it deduped onto a silent resume read, and a late
  failure of a discarded read is dropped (never painted over a newer answer).
  The cache is built from a whitelist (`toCachedInstructions`), so
  a `deadline` field in the response body can never be trusted. The invalid
  state offers an explicit **retry** that refetches that
  swap's instructions (a list refresh cannot repair a poisoned cached
  response). A successful read's result is independent of the list refresh that
  follows it. `/swaps/mine` is safety state too: a load applies only for the
  current wallet, only the newest load may replace membership/order, and swaps
  merge by monotonic `seq` (`lib/p2pSwapMerge.ts`) — a late response cannot
  re-show payment details after a newer response reported a dispute, while a
  **superseded** successful response may still advance content (never drop or
  reorder rows), so a dispute is not lost when a later poll starts and fails.
  The wallet guard is bound to the lifecycle: a different wallet clears
  wallet-scoped state and invalidates in-flight reads, while a lock/unlock of
  the same wallet keeps it for revalidation. Stored snapshots are
  validated on read and write (`payBy` a positive safe integer, fields
  non-empty): a malformed record is unreadable, never absent and never "past
  due" (`now() < NaN` used to be false and expired it). Every blob backend
  reserves `null` for a genuinely missing object and rejects a present
  primitive (`false`, `0`, `""`) or an S3 `200` with no record — otherwise a
  falsy value would read as "never written" before validation. The PostgreSQL
  first-write conflict re-reads the winning row through the validated getter
  instead of returning an unstored candidate. Machine confirmation filters the
  stored verdicts to the authoritative reference before applying the policy, so
  a receipt filed while the reference was unknown is never promoted.
  Because the per-swap `remark` is store-only, party reads, the proof check and
  the verdict expectations fall back to the frozen snapshot when a projection
  rebuild dropped it from the event. Tests: `cny.test.ts` "freezes the payment
  destination…", "freezes one destination under concurrent first reads",
  "refuses to rebuild instructions…", "re-freezes a legacy swap only when the
  destination and window are provable", "never invites payment to an
  already-expired snapshot", "expires on the frozen deadline…", "never expires
  a pending swap whose deadline cannot be proven", "stops serving a destination
  once its window has passed", "treats a malformed snapshot as unreadable,
  never as expired", "serves the frozen reference…"; `verify.test.ts` "does not
  machine-confirm when the swap reference is unknown", "does not promote a
  receipt filed while the reference was unknown"; `blob.test.ts` "persists the
  frozen payment instructions…", "distinguishes a missing object from an
  unreadable or corrupt one", "PgSettlementStore — instruction freeze conflicts",
  "does not turn a 200 with no record into \"absent\"";
  `expo-app/sources/lib/__tests__/p2pInstructions.test.ts` (dual-clock deadline:
  a backwards wall-clock jump and a stalled monotonic clock each still expire on
  time, seconds-only engine time is conservative, missing engine time → retry,
  a copy cached before suspension is `invalid` until revalidated, the response
  cannot inject `deadline` and only known fields are cached, payable → expired
  exactly at the deadline and for a late response, paused under a dispute,
  details kept after the claim); `e2e/playwright/tests/p2p-page.spec.ts`
  "revalidates payment instructions after a suspension (plain wallet)" (no read
  starts while hidden, no auto read on resume without a cache, a retry works
  while the discarded read is still held, that read's **late failure is not
  shown**, foreground revalidates exactly once, **I have paid** stays enabled)
  and "revalidates a stale instruction copy after unlocking a suspended wallet"
  (encrypted wallet locks on background → unlock → one revalidation, panel
  restored); `lib/__tests__/p2pSwapMerge.test.ts` (a late copy with a lower
  `seq` cannot overwrite a newer/disputed swap; a superseded response can
  advance a displayed swap but never drops or reorders rows; membership and
  order come from the newest list); `e2e/playwright/tests/p2p-page.spec.ts`
  "a superseded swap poll still advances a dispute" (a held seq-4 dispute
  response lands after a failing newer poll and hides the QR). Run the browser
  tests with a P2P build:
  `EXPO_PUBLIC_P2P_ENGINE_URL=/p2p npx expo export --platform web` served
  statically, then `E2E_P2P_ENGINE_URL=/p2p APP_URL=… playwright test -g
  'revalidates|superseded'`.
- **The seller can confirm a paid-but-unclaimed transfer from the app.** The
  engine already accepted `POST /swaps/:id/confirm` from `PAYMENT_PENDING` (the
  rescue hatch for a payment whose buyer never taps "I have paid"), but the
  wallet only rendered **Confirm received** in `PAYMENT_CLAIMED`, so a pending
  swap could expire and refund while the fiat sat in the seller's account. The
  seller card now shows the confirm action in both states
  (`P2pScreen.tsx`), with the same "money visible in your own account" warning.
  It is hidden while a dispute is open or a refund was arbitrated
  (`confirmFrozen`), because the engine's `frozen()` refuses those confirms.
  Test: `cny.test.ts` "lets the seller confirm a paid-but-unclaimed transfer".
- **The background workers scan by status, not by recency.** The escrow hook and
  the conflict sweep both read `listSwaps(500)` and filtered in memory, so a
  long tail of finished swaps could push an older eligible swap (a presigned
  `PAYMENT_VERIFIED` release, a `PAYMENT_CLAIMED` dispute timer) out of every
  tick — it would never settle. The store now exposes
  `listSwapsByStatus(statuses, limit, before)` (mem filter/sort, pg
  `e.status = ANY(...)` with a `(payload->>'at', swap_id)` keyset and a
  `p2p_swap_events (status)` index, blob delegates to its projection), and both
  workers walk the eligible set `SETTLEMENT_WORKER_PAGE` (200) rows per page,
  `SETTLEMENT_WORKER_MAX_PAGES` (25) pages per tick. The keyset cursor is **kept
  across ticks**, so a capped scan resumes where it stopped instead of
  rescanning the same front page forever (and a page that throws is retried,
  because the cursor only advances after a page completes). Each worker also
  takes a running flag **before its first await**, so overlapping ticks cannot
  share the cursor. Both knobs are forwarded by the two p2p compose files.
  Tests: `escrowSettle.test.ts` "finds an older verified swap behind a long tail
  of finished ones", "resumes a capped scan on the next tick…", "does not start
  a second scan while one is running".

## Notes as of 2026-11-28 (production-release review)

The release train refuses a dirty tree (`deploy/deploy.sh`, `deploy/tag.sh`,
`deploy.apk.sh`), so nothing below can ship until the working tree is committed
on purpose — `--commit` stages everything, so split it by area instead. Two
decisions still gate the release: does all the uncommitted work ship, and does
the USDT issuer go live (`deploy/env/.env.issuer.<region>` + HSM/treasury
settings; without it the release only skips the issuer step).

- **The shipped bundle can now reach the issuer.** `deploy/tag.sh` never baked
  `EXPO_PUBLIC_ISSUER_API_URL`, so even with `wallet-asset-issuer` deployed and
  `/issuer/*` routed, the app resolved no issuer: the USDT market, the deposit
  address and the redeem card were all silently absent. `tag.sh` now exports
  `/issuer` (same-origin, like `/p2p`; override with `ISSUER_API_URL`) and
  `constants/app.ts` resolves the URL per platform — web keeps the baked path,
  the Capacitor app has no such proxy and so uses `PROD_ISSUER_URL`
  (`https://wallet.bigt.ai/issuer`, the apex vhost that terminates `/issuer`),
  and `EXPO_PUBLIC_ISSUER_API_URL` overrides both (`lib/issuerApiUrl.ts`, unit
  tests). A deployment without the issuer still fails closed: the reads 404, so
  `lib/issuerQuote.ts` omits the issuer-backed market instead of binding it to a
  same-named token, and `getDepositAddress` returns null.
- **Issuer reads are time-boxed.** `services/ethBridge.ts` called `fetch`
  directly, and Home/Trade await `getIssuerAssets()` before they can show any
  market, so a blackholed issuer host left those screens (and the deposit
  address spinner) pending indefinitely. All three calls now go through
  `issuerFetch` (AbortController, 10 s, same pattern as `services/p2p.ts`).
- **Trade preselects the default market once.** The deep-link/default effect
  depended on `quotes`, so it ran once with the BC-only placeholder and again
  when the real list arrived, re-selecting the pair and re-firing the
  chart/market requests — it could overwrite a pair the user had just tapped.
  It now waits for `quotesReady`.
- **Review checklist that passed statically** (no runtime here — no node, no
  docker daemon, no Postgres): `assert_mainnet_default`; all release shell
  scripts parse (`bash -n`); every compose file and the CI workflow parse; no
  tracked key/keystore/`.env` (`git ls-files`), `deploy/env/` and
  `deploy/.image/` are gitignored; root lockfiles untouched; `region.sh` syncs
  an **allowlist** (compose files + the two `schema.sql`) and refuses key
  material; the migrations are re-runnable (`IF NOT EXISTS`, the blank-ref
  quarantine matches a non-null blank so a second pass is a no-op);
  `hasUsablePayout` and `USABLE_PAYOUT_SQL` agree on `0x` + 64 hex;
  `isAmbiguousClaim`/`AMBIGUOUS_CLAIM_SQL` agree including blank strings.
  Unrun here and required before shipping: workspace build + typecheck, the
  three unit suites, `pg-smoke.ts` on PostgreSQL 16, the Playwright P2P/Ethereum
  specs, `e2eremote.sh`/`e2etest.sh`, `yarn audit`, the image/manifest build and
  the per-region smoke test.

## Notes as of 2026-11-29

- **Deposit/withdraw and Ethereum safety pass.** A failing `eth_estimateGas`
  is now split by cause: a revert/insufficient message raises
  `TransferWouldFailError` and the UI refuses to sign (Submit off, reason
  shown), while a transport error keeps the gas floor but marks the preview
  `gasEstimated: false`. `lib/eth/errors.ts` owns the classification (code 3
  or well-known revert text), so an unknown provider error can never silently
  become "would fail". Deposit scans trust only built-in/user-added token
  contracts (`lib/eth/deposits.ts`); a spam contract that calls itself USDT is
  dropped. `EthAssetBalance.raw` is `bigint | null`, so a failed read is
  "Balance unavailable" (Max disabled, no false "insufficient"), and a failed
  `eth_getLogs` chunk sets `incomplete` instead of vanishing.
- **Review and tracking.** `/withdraw` repeats the full EIP-55 address (the
  confirm sheet also gets it as text for the WebAuthn path), warns for a
  never-used recipient (`isFirstTimeRecipient`), and names TRON/Bitcoin inputs
  (`detectAddressFamily`). Records carry `chainId`/`from`/nonce/fees/target/data;
  legacy rows count as mainnet, and only the selected chain's pending rows are
  re-queried. `EthActivityWatcher` polls pending withdrawals (one success/
  failure notice, deduped) and new deposits (seed once, ≤5 notices/tick), so
  leaving `/withdraw` does not lose the notice. A pending row blocks a second
  send and offers Speed up / Cancel (`sendReplacement`: same nonce, fees
  ≥ 12.5% higher; cancel is 0 ETH to self). `/withdraw` scans EIP-681 URIs via
  `lib/eth/scan.ts` (wrong chain or token rejected). Deposit rows open the
  explorer and show confirmations.
- **Review fixes (deposit/withdraw pass).**
  - The address-index chain check now compares **block hashes**:
    `GET {base}/blocks/{number}` (the configured base already ends in
    `/api/v2`) against our RPC's `eth_getBlockByNumber('latest')`. The old
    `${base}/api/v2/config` became `/api/v2/api/v2/config` (404) on every real
    Blockscout, so the safeguard never ran. A lagging/unknown index is allowed;
    a hash mismatch is refused.
  - Pending state is scoped by **signing account** (`WithdrawalRecord.from`)
    and resolved by **nonce**, not receipt alone: once the account's mined
    nonce passes a row's nonce, a sibling receipt marks the others `replaced`;
    no sibling receipt marks them `dropped`. Speed up/Cancel no longer flips
    the original to `replaced` on broadcast, so a mined original still records
    its success and notice. Legacy rows without `from`/nonce are
    non-replaceable but get a **Dismiss** action, so they cannot block sends.
  - The withdrawal watcher state is keyed
    `notifications/eth/<account>/<chainId>`, and deposit notices are seeded only
    from a **complete** scan (`planDepositNotices(..., {complete})`), so a
    failed first tick can no longer replay the 50k-block window as new.
  - `/withdraw` reconciles from storage every 5 s and on foreground, so a row
    finalized by the watcher unsticks Submit without a remount.
- **Second review (deposit/withdraw pass).**
  - The address-index chain check no longer compares our **head** with the
    index (`GET {base}/blocks/{our-head}`). That was always 404 on a shorter
    index (so a mainnet RPC + Sepolia index was never caught) and normally 404
    on a correct lagging index too, while a tip reorg could falsely refuse it.
    It now reads the index's own tip (`GET {base}/blocks`), probes a block ~12
    confirmations below the **lower** of the two heads, and compares that
    block's hash on both sides. A lagging index is accepted, a reorg at the tip
    cannot cause a false alarm, and a much shorter Sepolia index behind a
    mainnet RPC is refused.
  - Withdrawal history links use `findEthChainById(withdrawalChainId(row))`, so
    a row sent on Sepolia opens Sepolia's explorer even when mainnet is the
    selected network.
  - A confirmed `kind: 'cancel'` transaction announces **Transaction
    cancelled** (`eth.cancelledTitle/Body`) instead of the old "Sent 0 USDT";
    `withdrawalStateKey` shows the replaced original as **Cancelled** rather
    than the generic "Replaced".
  - Tests: `services/__tests__/eth.test.ts` covers the shorter-index refusal,
    lagging/ahead acceptance and the unknown path; `lib/eth/__tests__/
    activity.test.ts` covers the cancel notice kind; `lib/__tests__/
    withdrawLocal.test.ts` covers the cancelled history label; `lib/eth/
    __tests__/chains.test.ts` covers the per-chain explorer link.
- **Verification (2026-11-29, second review).** `npx tsc --noEmit` clean;
  `npx vitest run sources/lib sources/services sources/components` = 528 passed
  / 3 skipped (the skipped three are the opt-in real-EVM integration test);
  Playwright `ethereum.spec.ts` = 20/20 passed against a fresh web build with
  `e2e/eth-rpc-mock.mjs`. `./e2e/eth-integration.sh` = 3/3 passed against a
  local anvil (`ETH_RPC=http://127.0.0.1:18545`). This environment had no Node
  or Docker daemon; Node 20.19.0 and Foundry were installed under
  `/tmp/opencode`, and the Docker path of `eth-integration.sh` was **not** run
  (the reusable-node path was). Playwright previously needed a
  navigation-helper fix (pushed screens expose the bottom-bar "Menu", not
  "Open navigation menu").
- **Third review of the deposit/withdraw pass (review findings fixed).**
  - A deposit payment that was sped up is resolved through `replacedBy`
    (`resolveDepositPayment`): the deposit history shows the transaction that
    mined as sent (pending issuer credit), never the replaced original as
    **Failed**, and one row per payment (the superseded hash is dropped from
    the merged list). A Speed up also keeps `kind: 'deposit'`, so its notice is
    the deposit confirmation instead of a withdrawal "sent";
    `eth.state_dismissed` is now translated in all 12 locales.
  - History **Clear** is only offered when a settled row of the current account
    + chain exists, and **Dismiss** is only offered for this signing account's
    own pending row (both the render and the action check it).
  - The address index is now **per network**: Sepolia defaults to the public
    Blockscout index (`ETH_SEPOLIA_INDEX_URL`, `EXPO_PUBLIC_ETH_SEPOLIA_INDEX_URL`
    overrides) because the platform `/ethindex` proxy serves mainnet; switching
    networks drops an asset the new chain does not have (Sepolia no longer keeps
    a mainnet USDT row ending in "Balance unavailable"). The e2e mock serves a
    per-chain block hash so the index/chain check is actually exercised.
  - Deposit notices use **per-source watermarks** (`watermark` for the token
    scan, `nativeWatermark` for the lagging address index), so a >300-row
    history cannot replay after trimming while a native deposit the index
    reports late is still announced.
  - New user-facing strings (`withdraw.depositPayment`, `deposit.state_confirming`,
    `deposit.gasAvailable`, `deposit.gasUnknown`, `eth.depositsFailed`,
    `eth.depositPaymentConfirmed*`, `eth.state_dismissed`) are translated in all
    locales; `docs/ethereum.md` documents the per-network index and the
    per-source watcher baseline.
  - Verification: `npx tsc --noEmit` clean; `npx vitest run sources/lib
    sources/services sources/components` = 548 passed / 3 skipped;
    Playwright `ethereum.spec.ts` = 33/33 against a fresh web build (Node
    20.19.0 installed under `/tmp/opencode`). The opt-in real-EVM
    `eth-integration.sh` was not run (no anvil/docker here).

## Notes as of 2026-11-29 (BIG on Ethereum, bidirectional)

- **BIG.eth is a federated ERC-20 bridge, not the L0 vault peg.** `contracts/`
  is a standalone Foundry project (`BigtAiToken` on OpenZeppelin v5.0.2
  `ERC20` + `AccessControl`, vendored under `contracts/lib`; 6 decimals,
  immutable cap, `MINTER_ROLE`-only mint, no proxy/owner drain). Deploy with a
  Safe admin and an HSM/MPC minter. `forge test` = 8/8.
- **Issuer bridge mode.** `ASSETS_JSON` gains an optional `bridge` block on an
  EVM asset with `l1TokenId: "bc"`, decimals 6/6, a required `chainId` and
  `redemptionAddress === l1CustodyAddress`. `wrap` verifies a confirmed L1 BIG
  output + memo, credits the reserve atomically in `putRedeemRequest`, mints via
  the new `treasury-mint` command and settles as `wrap` (supply increases, no
  L1 holder credit). `unwrap` watches the ERC-20 into a per-user address (kind
  `unwrap`, **no** reserve credit), pays native BIG on L1, verifies the payout
  output and settles as `unwrap` (supply and reserve fall, no holder debit). A
  `Transfer` from the zero address is ignored by the deposit scanner so a mint
  to a deposit address can never create a second payout. `BRIDGE_LIVE=1` is the
  operator switch; `/assets` publishes `wrapReady`/`unwrapReady` separately, so
  a missing L1 payout signer no longer advertises an unwrap address.
- **Status/health.** `/bridge/status?assetId=big` reports reserve/supply,
  on-chain `totalSupply`, ERC-20 custody, in-flight wraps, L1 custody and the
  invariant. Because BIG.eth has no burn, the identity is
  `totalSupply === ledger supply + ERC-20 custody` (an unwrap leaves the token
  in the per-user deposit address); `/health` fails only outside the finality
  window when that identity or the L1 custody cover fails. The contract cap is
  cumulative minted supply, so wrap admission checks
  `totalSupply + pendingWrap + amount <= maxSupplyRaw` (the ledger supply alone
  let a re-wrap pass and revert on chain).
- **Wallet.** `/big-bridge` (NETWORK, next to Ethereum) has L1 → Ethereum and
  Ethereum → L1 tabs. Every contract/address/limit/chain id comes from the
  issuer's `/assets` (`lib/bigBridge.ts` checksum-validates the base58 custody
  address, rejects a half-valid row and blocks both directions on a chain-id
  mismatch); wrap reuses the signed-intent + `payOnLayer1` flow, unwrap reuses
  `prepare/sendTokenTransfer` with a fee ceiling. History queries both the
  primary and EC accounts (a wrap is stored under the primary, an unwrap under
  the EC account), polls every 15 s and raises a system notice when a mint or
  payout completes. `system.bigBridge*` notices and the `bigBridge.*` screen
  block are translated in all 12 locales.
- **Verification (2026-11-29, final review pass):** issuer `tsc --noEmit`
  clean and `vitest run` **281 passing / 0 failed** (23 files); app
  `tsc --noEmit` clean and `vitest run sources/lib sources/services`
  **573 passing / 3 skipped**; `contracts: forge test` **8/8**;
  Playwright `e2e/playwright/tests/big-bridge.spec.ts` **11/11** against a
  fresh `EXPO_PUBLIC_E2E_AUTOCONFIRM=1` web export + issuer/RPC routes
  (render, wrap happy path, pause/rotation re-check, unwrap send, history,
  probe failure, minimum, pause, wrong network, malformed custody), and the
  full `e2e/playwright/tests/ethereum.spec.ts` **38/38** on the same build.
  Serve the export with a **threaded** static server: a single-threaded
  `python -m http.server` makes several Ethereum specs time out/flap, and its
  POST 501 is not the 404/405 the "missing proxy" spec expects.
  `pg-smoke.ts` was **not** run here (no PostgreSQL/docker daemon), nor a
  Sepolia/mainnet deployment (no funds/keys); the new
  `sumPaidBridgeUnwraps` SQL has not been exercised against Postgres.
  The end-to-end wrap **send** still needs a funded L1 harness; the specs
  cover the wrap path only up to the issuer-published target.
- **Unwrap pays a base58 EC account, and wrap does not credit an L1 balance.**
  A PQ address envelope does not expose the pubkey hash the node indexes, so
  `/deposit-address?assetId=big` refuses a PQ account (400) and the screen
  derives the EC key's base58 address (`l1AccountFromEcKey`). `settleOperation`
  gained `wrap`/`unwrap` effects: wrap raises supply/reserve but not a holder
  balance (the user was paid on Ethereum); unwrap retires supply/reserve with no
  pending debit. `getIssuerAssets` now accepts the issuer's **base58** L1
  `redemptionAddress` as well as an EVM one (it used to drop every real
  redemption row).
- **Bridge review fixes (2026-11-29, second pass).** A failed on-chain probe is
  now *unknown*, never agreement: `/bridge/status` sets `invariant.ok=false` and
  `/health` adds a `bridgeBreaches` entry, and the wallet shows the probe reason
  instead of "Ledger and on-chain checks agree". Every in-flight unwrap used to
  look insolvent (`totalSupply < supply + custody` while the ERC-20 sat in
  custody awaiting its L1 payout), so `sumPendingBridgeUnwraps` now widens the
  allowed window downward and `/bridge/status` publishes `pendingUnwrapRaw`.
  Wrap admission counts **admitted-but-unminted** wraps
  (`sumAdmittedBridgeMints`) and re-checks the cumulative contract cap inside
  `putRedeemRequest` under a per-asset `pg_advisory_xact_lock`, so two accepted
  wraps cannot both fit a cap that only allows one. The `bigBridge.*` screen
  block is translated in all 12 locales, and Playwright `big-bridge.spec.ts`
  now drives the wrap happy path against a same-origin L1 stub (one funded BIG
  UTXO): it asserts the exact custody address, 1:1 amount, memo
  `wallet-redeem:v1:big:<amount>:<account>` and the `/redeem-intents` payload,
  plus the probe-failure notice. `pg-smoke.ts` grew admission/pending-unwrap
  cases; it was not run here (no PostgreSQL daemon), and `big-bridge.spec.ts`
  needs a fresh `EXPO_PUBLIC_E2E_AUTOCONFIRM=1` web export — a stale `dist/`
  fails the pause/network/custody cases.
- **Bridge review fixes (third pass).** (1) The supply invariant's deficit
  direction is now `onChainTotalSupply >= supplyRaw`, not
  `>= supply + custody - pendingUnwrap`: `erc20CustodyRaw` is read at `latest`
  and includes a transfer the scanner has not recorded yet, which is extra
  backing. (2) `custodyCovers` subtracts `sumPaidBridgeUnwraps` (a usable
  `payout_ref`, unsettled), because a broadcast payout spends the custody UTXO
  before the ledger reserve falls. (3) `main.ts` resolves the L1 signer through
  `src/signerMode.ts`, shared with `cli.ts`, so an explicit
  `L1_SIGNER=refusing` (or local without `L1_URL`) can no longer be advertised
  as `unwrapReady`. (4) Wrap re-reads `/assets` before `payOnLayer1` **and**
  after the approval sheet, refusing a pause/rotation/limit change
  (`checkWrapReadiness`, `lib/bigBridge.ts`); two Playwright cases cover it.
  (5) The screen used camelCase (`errUnlock`) while i18n defines
  `err_unlock`/`err_l1`/`err_no_l1`; fixed, and the i18n test now reads every
  locale's `bigBridge` block (the generic parser skipped the minified one) and
  checks each `t('bigBridge.…')`. (6) `/assets` withholds
  `bridge.l1CustodyAddress` while paused/unready; the client accepts a paused
  row without one but not an open row. (7) Funded wraps now defer on an
  L1/EVM read failure (`verifyRedemption`, `externalSupply`, payout receipt)
  and unwrap payout reads defer instead of failing a broadcast row. (8) The
  token uses vendored OpenZeppelin v5.0.2; `/metrics` publishes the bridge
  series (`invariant_ok`, paused, pending/paid, on-chain supply, custody,
  failed wrap/unwrap), with `NaN` for unknown on-chain values.
- **Bridge review fixes (2026-11-29, fourth pass).** (1) The wrap confirm sheet
  and the pending-funding list printed the raw smallest-unit amount with a
  "BIG" label (a 1,000,000× overstatement). Both now use
  `bridgeDisplayAmount` (`lib/bigBridge.ts` → `formatUnits`, 6 dp); a unit test
  pins `1_000_000n → "1"` and the Playwright failed-wrap case asserts the
  pending row shows `· 1`, not `· 1000000`. (2) `cli sweep` selected every
  per-user EVM asset, so adding the documented BIG row (bridge assets have no
  `custodyAddress`) threw for the whole run, and an omnibus would have moved
  unwrap backing. `runSweep` now skips `asset.bridge` and refuses an explicit
  bridge `SWEEP_ASSET_ID`; `config.ts` requires `depositAddressMode: "per-user"`
  and rejects `custodyAddress` on a bridge. (3) `/bridge/status`, `/health` and
  `/metrics` each rebuilt the probe on every request (the wallet polls every
  15 s). `buildServer` now caches one probe per asset per
  `BRIDGE_PROBE_TTL_MS` (default 15 s) with single-flight and re-reads once per
  window when a cached value would report a breach (so a just-settled wrap
  cannot keep `/health` red). The probe is two `eth_call`s (`totalSupply`,
  `cap`) plus one address-indexed L1 custody read; ERC-20 custody
  (`erc20Custody`) is a cheap ledger `SUM` of recorded unwraps, not a
  per-address `balanceOf` fan-out. Tests: `bridge.test.ts`
  probe-cache/forced-refresh and `sweep.evm.test.ts` bridge-skip cases.
- **Bridge review fixes (2026-11-29, fifth pass).** (1) The wallet gates both
  send paths on a live `/bridge/status`: `invariant.ok`/`probeError` plus, for
  a wrap, a known `wrapHeadroomRaw` (`effectiveCap - onChain - pending -
  admitted`). A failed probe or a full cumulative mint cap disables the action
  and is re-checked immediately before and after the confirm sheet, so the L1
  BIG / ERC-20 transfer is not sent only to be rejected at admission
  (`bridgeStatusGate`, `big-bridge.tsx`; Playwright unverifiable + cap cases).
  (2) `/health` now includes `capConsistent` in its `bridgeBreaches`, so a
  configured cap above the deployed `cap()` cannot stay green. (3)
  `sumPendingBridgeMints`/`sumPendingBridgeUnwraps` count only
  `pending`/`processing`, so a failed wrap whose mint nevertheless landed
  surfaces as `supplyWithinFlight:false` instead of masking an over-mint.
  (4) An out-of-range unwrap whose ERC-20 was returned off-chain can be marked
  terminal `refunded` with `cli.js refund <id>` (no payout ref/attempt); the
  row is never claimable and is excluded from both pending and custody sums,
  so a later limit change cannot pay a second leg. Schema/domain/metrics gained
  the status, and the wallet shows it. Verification in the container:
  issuer 297/297, app 575 passed / 3 skipped (2 unrelated `walletFile` browser
  tests fail with `URL is not a constructor`), `forge test` 8/8, Playwright
  `big-bridge.spec.ts` 14/14 and `ethereum.spec.ts` 38/38. `pg-smoke.ts` and a
  Sepolia/mainnet deployment remain unrun (no PostgreSQL/docker daemon, no
  keys/funds); live evidence is still the launch gate.

- **Bridge review fixes (2026-11-29, sixth pass).** The wallet's wrap preflight
  and the authoritative admission disagreed for one row: a `failed` wrap that
  carries a usable `payout_ref` (a reverted/mismatched mint, retried later) was
  counted by neither `sumPendingBridgeMints` (only `pending`/`processing`) nor
  `sumAdmittedBridgeMints` (excludes a recorded payout), while the
  in-transaction admission counted every non-`completed` wrap. `/bridge/status`
  therefore advertised headroom that `POST /redeem-intents` then refused with
  `409` — after `doWrap` had already sent the irreversible L1 BIG into custody.
  A new `sumCapReservingBridgeMints` is now the single definition used by
  `wrapHeadroomRaw`, the route pre-check and `putRedeemRequest` (memory + pg):
  every unsettled wrap except `completed`/`refunded`, so a failed-with-payout
  row keeps its capacity for the retry (if it did land it is also in `onChain`;
  counting it twice only refuses a wrap, never strands one).
  `sumPendingBridgeMints` is unchanged and still drives `supplyWithinFlight`, and
  `/bridge/status` publishes `capReservingWrapRaw` beside `pendingWrapRaw`/
  `admittedWrapRaw`. Tests: `bridge.test.ts` "publishes the same wrap headroom
  that admission enforces after a failed mint", `store.test.ts` "keeps cap
  capacity reserved for a failed wrap that may be re-minted", plus
  `pg-smoke.ts` checks for the new sum and the refused follow-up admission.
  Verification (2026-11-29): issuer `tsc --noEmit` clean and `vitest run`
  **299/299**; app `tsc --noEmit` clean and `vitest run sources/lib
  sources/services sources/components` **577 passed / 3 skipped**; `forge test`
  **8/8**; `pg-smoke.ts` **RESULT=OK** against a local PostgreSQL 16.2 (no
  docker daemon; a zonky embedded-postgres tarball was run from `/tmp`);
  Playwright `big-bridge.spec.ts` **14/14** and `ethereum.spec.ts` **38/38**
  against a fresh `EXPO_PUBLIC_E2E_AUTOCONFIRM=1` export. No Sepolia/mainnet
  deployment was performed here (no keys/funds), so live evidence is still the
  launch gate.
