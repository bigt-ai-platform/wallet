# BIG on Ethereum (BIG.eth) — bidirectional bridge runbook

BIG is the native Bigt-Ai token (`bc`, **6 decimals**). `BIG.eth` is an ERC-20
with the same 6 decimals and symbol, minted only by the issuer's HSM/MPC
minter. This document covers both directions, the trust model, the operator
configuration and the launch checklist.

This is a **federated/custodial** bridge operated by `services/asset-issuer`,
not the trustless L0 vault peg (see `docs/external-assets.md` §1: the L0 bridge
only understands Bigt-Ai nodes, so an Ethereum peg needs an off-chain relayer).

```
wrap    L1 BIG ──pay to custody + memo──► issuer verifies confirmed output
        ──signed intent names the EVM recipient──► BIG.eth mint

unwrap  BIG.eth ──ERC-20 transfer to the per-user issuer address──►
        issuer waits for Ethereum `finalized` ──► native BIG paid on L1
```

## 1. Token contract

`contracts/` is a standalone Foundry project (`contracts/README.md`):

- OpenZeppelin Contracts v5.0.2 `ERC20` + `AccessControl` (vendored under
  `contracts/lib/openzeppelin-contracts`), with a 6-decimal override;
- name `Bigt-Ai`, symbol `BIG`, `decimals() = 6`, immutable cap;
- `mint(address,uint256)` only with `MINTER_ROLE`, bounded by the cap;
- `DEFAULT_ADMIN_ROLE` rotates the minter; no proxy, no owner drain, no
  upgradeability; `transferFrom` needs the holder's allowance;
- recommended cap `10^17` raw = 100 billion BIG (equal to the native supply).

Deploy with a Safe as admin and the HSM/MPC address as the minter. Never put a
private key in the repository or in `ASSETS_JSON`.

## 2. Issuer configuration

`ASSETS_JSON` row (single line; use the deployment's real addresses):

```json
{
  "assetId": "big",
  "symbol": "BIG",
  "depositKind": "evm",
  "contract": "0x<BIG_ETH>",
  "depositAddressMode": "per-user",
  "l1TokenId": "bc",
  "redemptionAddress": "<L1_BRIDGE_ADDRESS>",
  "externalDecimals": 6,
  "l1Decimals": 6,
  "maxSupplyRaw": "100000000000000000",
  "maxMintRaw": "1000000000000",
  "enabled": true,
  "bridge": {
    "l1CustodyAddress": "<L1_BRIDGE_ADDRESS>",
    "chainId": 1,
    "minWrapRaw": "1000000",
    "maxWrapRaw": "1000000000000",
    "minUnwrapRaw": "1000000",
    "maxUnwrapRaw": "1000000000000",
    "l1FeeFloatRaw": "100000000",
    "paused": false
  }
}
```

Rules enforced at startup (`src/config.ts`) and again at execution:

- `depositKind` must be `evm`, `contract` a 20-byte address, `l1TokenId` `bc`,
  and both decimals `6` (the bridge is 1:1 in raw units);
- `depositAddressMode` must be `per-user`: an ERC-20 transfer has no memo, so a
  shared address cannot attribute an unwrap to an L1 account;
- `custodyAddress` must stay unset. The ERC-20 in the per-user addresses is
  unwrap backing, not a deposit to consolidate; `cli sweep` skips every bridge
  asset (and refuses one named with `SWEEP_ASSET_ID`) instead of moving that
  backing into an omnibus;
- `redemptionAddress` must equal `bridge.l1CustodyAddress` — one key receives
  the L1 funding and one verifier proves it;
- `chainId` is the Ethereum chain the issuer mints/monitors on (1 mainnet,
  `11155111` Sepolia); the wallet refuses both directions when its selected
  chain differs;
- `paused` must be a JSON boolean: a `"true"` string is a typo and fails
  startup instead of silently unpausing the safety switch;
- minimums/maximums are positive and `min <= max`;
- `maxWrapRaw <= maxMintRaw` (the per-operation mint cap);
- a typo fails startup, never a silent fallback.

Unwrap pays the account's **EC (base58)** L1 address. The issuer verifies that
payout from the address's pubkey hash; a PQ address envelope does not expose
that hash, so `/deposit-address?assetId=big` refuses a PQ account (400) instead
of allocating an address whose payout could never be proven.

Environment (see `deploy/env.issuer.example`):

| Variable | Meaning |
|---|---|
| `ETH_RPC_URL` | Ethereum RPC used for deposit scanning, mint-receipt verification and the status probe |
| `L1_URL` | Order-chain API used to read public outputs (keyless) |
| `TREASURY_RELEASE_COMMAND` + `ALLOW_LIVE_TREASURY=1` | HSM/MPC command; `treasury-mint` mints BIG.eth, `treasury-release` pays other assets |
| `L1_SIGNER=command` + `L1_MINT_COMMAND` (or `L1_ISSUER_KEY` on Test) | pays native BIG for unwrap |
| `BRIDGE_LIVE=1` | operator switch; without it bridge work stays queued and `/assets` does not publish a usable bridge |

The command signer protocol is in `docs/issuer-hsm-adapter.md`. `treasury-mint`
receives `{op:"treasury-mint", assetId, destination, externalRaw, operationId}`
and must dedupe on `operationId`, returning the original transaction hash on a
retry.

Readiness is per direction: `/assets` publishes `bridge.wrapReady` only when the
L1 funding verifier plus the treasury mint adapter exist, and
`bridge.unwrapReady` only when the L1 payout signer plus the indexed payout
verifier exist. A deployment with a mint adapter but no L1 signer therefore
offers wrap and refuses the unwrap address, instead of accepting a transfer it
can never pay. The HTTP process resolves the signer with the worker's own
helper (`signerMode.ts`): an explicit `L1_SIGNER=refusing` wins over a leftover
`L1_ISSUER_KEY`, and `local` needs both `L1_URL` and `L1_ISSUER_KEY`. Without
that, `/assets` could advertise unwrap while the worker claims nothing.

`/assets` also withholds `bridge.l1CustodyAddress` (and the top-level
`redemptionAddress`) whenever wrap is unready or the bridge is paused, so no
client can copy a payment target for a transfer the issuer will refuse.

## 3. Wrap (L1 BIG → BIG.eth)

1. The wallet reads `/assets`, requires `bridge.wrapReady === true`, the
   issuer's `bridge.chainId` to equal the selected Ethereum chain and
   `paused === false`, and takes the ERC-20 contract and L1 custody address
   from that response. The custody address is checksum-validated as base58
   before it can become a payment target.
2. It reads `/bridge/status` and requires `invariant.ok === true` plus a known
   `wrapHeadroomRaw` that covers the amount. The check is repeated immediately
   before the L1 payment and again after the confirmation sheet: a failed probe
   or a full cumulative mint cap would otherwise take the user's irreversible
   L1 BIG and only be rejected at admission. `wrapHeadroomRaw` is the same
   number admission enforces (`effectiveCap - onChainTotalSupply -
   capReservingWrapRaw`), where `capReservingWrapRaw` counts every unsettled
   wrap whose mint may still land — including a `failed` wrap with a recorded
   payout, which is retried; unknown headroom disables the wrap.
3. It validates the amount against `minWrapRaw`/`maxWrapRaw`, then pays exactly
   that amount of `bc` to the custody address with memo
   `wallet-redeem:v1:big:<amountRaw>:<account>` (`payOnLayer1`).
4. It signs a v2 redeem intent (`assetId: "big"`, EVM destination, L1 funding
   tx hash) and posts `/redeem-intents`.
5. The issuer's `BigtAiRedemptionVerifier` reads the custody address's output
   **history** and requires a **confirmed** output of the exact token/amount
   with that exact memo (spent is fine: a custody payout may already have used
   it), then stores `kind:"wrap"`, the canonical outpoint and credits the
   reserve in the same transaction (`putRedeemRequest(..., {reserveDeltaRaw})`).
6. The executor first checks the contract's **cumulative minted** supply
   (`eth_call totalSupply`) plus any recorded in-flight wraps against
   `min(maxSupplyRaw, cap())`, because the ledger supply falls on unwrap while
   the contract cap never does. It then calls `treasury.mintWrapped`, records the hash before
   settlement, waits for a **finalized** receipt containing a `Transfer` log
   **from the zero address** to the destination, then settles as `wrap`
   (supply increases by the same L1 amount; no L1 holder balance is credited,
   because the user was paid on Ethereum).

A retry never mints twice: the mint hash (`payout_ref`) is recorded before the
ledger write, and `payout_attempted_at` blocks an ordinary requeue after an
ambiguous signer call.

## 4. Unwrap (BIG.eth → L1 BIG)

1. The wallet requires `bridge.unwrapReady === true`, the same `chainId` and
   `paused === false`, then asks `/deposit-address?assetId=big` for its per-user
   Ethereum address (the address is the attribution key; an ERC-20 transfer has
   no memo). The issuer refuses the address while unwrap is unready or paused:
   allocating one would take a transfer the worker cannot settle. The wallet
   also requires `/bridge/status` `invariant.ok === true` before and after the
   confirmation sheet (a failed probe or custody shortfall is unknown state),
   and the screen hides the address entirely while that check fails.
2. It sends BIG.eth there (EIP-1559, fee ceiling approved on the confirm sheet).
3. The scanner watches the token contract, skips any `Transfer` **from the zero
   address** (that is a wrap mint, not a deposit), and records `kind:"unwrap"`
   **without** crediting the reserve.
4. The executor verifies the deposit receipt at Ethereum finality, pays native
   BIG to the account through the L1 signer, records the L1 hash, and only then
   settles as `unwrap`: reserve and supply each decrease by the amount, with no
   holder-balance debit (the L1 side was never credited). The ERC-20 remains in
   the issuer's deposit address, which is why the invariant tracks custody.
5. `verifyL1Payout` reads the account's output **history** and requires a
   confirmed L1 output of the exact token/amount; a spent output still settles
   (the user may already have moved it), while a pending output keeps the row
   queued and never re-pays.

## 5. Invariants and monitoring

- `supply <= reserve` per asset, enforced in the domain and by a Postgres
  `CHECK`; `settleOperation` refuses an over-release.
- `GET /bridge/status?assetId=big` reports `reserveRaw`, `supplyRaw`,
  `onChainTotalSupply`, `configuredSupplyCapRaw`, `contractCapRaw`,
  `effectiveSupplyCapRaw`, `erc20CustodyRaw`, `pendingWrapRaw`,
  `admittedWrapRaw`, `capReservingWrapRaw`, `wrapHeadroomRaw`,
  `pendingUnwrapRaw`,
  `l1CustodyBalanceRaw`, pause state, per-direction
  readiness and an `invariant` block. Because unwrap is a custody transfer
  (BIG.eth has no burn), the identity is
  `onChainTotalSupply === supplyRaw + erc20CustodyRaw`, not
  `onChainTotalSupply === supplyRaw`.
- **`erc20CustodyRaw` is the ledger's recorded unwrap total**, not a
  `balanceOf` scan over the per-user addresses. A wrap mint may name one of
  those addresses as its destination; counting that balance as custody would
  include the same tokens in both ledger supply and custody and hide a minter
  over-mint forever. A phantom mint to a per-user address now shows
  `supplyMatches:false`, is outside the in-flight window, and reddens
  `/health`. The recorded total also keeps the ordinary finality gap green:
  before a transfer is recorded the ledger supply still includes those tokens,
  so `totalSupply === supply + custody` still holds. A wrap mined but not yet
  settled is `pendingWrapRaw`; an unwrap whose ERC-20 is already in custody but
  whose L1 payout has not settled is `pendingUnwrapRaw`. The status stays `ok`
  while `supplyRaw <= onChainTotalSupply <= supplyRaw + erc20CustodyRaw +
  pendingWrapRaw`. Both pending sums count only `pending`/`processing` rows: a
  `failed` row is not healthy in-flight work, so a failed mint that nevertheless
  landed shows `supplyMatches:false`/`supplyWithinFlight:false` and reddens
  `/health` instead of masking an over-mint. Capacity is a different question:
  `capReservingWrapRaw` deliberately includes a `failed` wrap, because a retry
  still needs the headroom (see below).
- **L1 proofs read output history, not current spendable outputs.** The custody
  account both receives wrap funding and pays unwrap payouts, so a funding
  output can be spent before the worker re-verifies it, and a user can spend an
  unwrap payout before the next pass. Both `BigtAiRedemptionVerifier` and
  `BigtAiL1PayoutVerifier` therefore use the node's address-indexed
  `getOutputsHistory`; a confirmed historical output (even `spent:true`) is a
  valid proof. `getOutputs` (current spendable set) must never be the proof
  source: it made a spent funding output look absent (failed wrap with the L1
  BIG already spent) and a spent payout look unpaid (permanently pending row
  with the user already paid).
- **Liquid L1 custody excludes spent and spend-pending outputs.**
  `l1CustodyBalanceRaw` sums only confirmed history rows with
  `spent:false`/`spendPending:false`, so a custody output already committed to
  an unwrap payout cannot cover another one. The custody-cover check still uses
  `reserveRaw - paidUnwrapRaw + l1FeeFloatRaw`: a broadcast L1 payout spends the
  custody UTXO immediately while the ledger reserve only falls when the payout
  confirms; subtracting the paid amount keeps `/health` green during that
  normal window. `paidUnwrapRaw` counts only rows with a usable `payout_ref`,
  not unpaid custody transfers.
- **The deployed `cap()` also bounds admission.** The configured
  `maxSupplyRaw` can be higher than the immutable contract cap (a typo or a
  deployment with a different cap). Admission reads `cap()` and admits only up
  to `min(maxSupplyRaw, cap())`; the executor repeats the check before signing,
  and `/bridge/status` reports both values. A config above the contract cap sets
  `invariant.capConsistent:false` and reddens `/health` until they agree.
- A failed probe (`probeError`) sets `invariant.ok = false` and adds a
  `bridgeBreaches` entry to `/health`: a down `ETH_RPC_URL` is unknown state,
  never agreement. The wallet shows the probe reason and never claims the
  ledger and the chain agree.
- `GET /health` is `ok:false` when the ledger breaches, when the ERC-20
  identity fails (outside the in-flight window), when L1 custody is short, when
  the configured cap exceeds the deployed `cap()` (`capConsistent:false`), or
  when a bridge probe failed. Each case adds a concrete `bridgeBreaches` entry.
- The contract cap bounds **cumulative minted** supply. Once unwraps have
  reduced the ledger supply, re-wrapping can reach the contract cap even though
  `supply <= reserve`; the API and executor therefore check
  `onChainTotalSupply + capReservingWrapRaw + amount <=
  min(maxSupplyRaw, cap())` and refuse the wrap before signing.
  `capReservingWrapRaw` counts **every** unsettled wrap whose mint may still
  land: admitted-but-unminted work (their L1 BIG is in custody), a mint whose
  hash is recorded but not settled, and a `failed` wrap with a recorded payout
  (its retry will mint again). The same sum drives `/bridge/status` headroom,
  the route pre-check and the in-transaction admission inside
  `putRedeemRequest` (serialized per asset with a transaction-scoped advisory
  lock), so the capacity the wallet is shown can never be refused by admission
  — a `failed` mint used to escape both `pendingWrapRaw` and `admittedWrapRaw`
  and silently handed its capacity to a newer wrap, which then returned `409`
  after the user's L1 BIG had been sent. `admittedWrapRaw` remains published as
  the `pending`/`processing` part only. `/bridge/status` also publishes
  `wrapHeadroomRaw`; the wallet refuses the L1 payment when the headroom does
  not cover the amount (and again after the confirm sheet), so the user's BIG is
  not taken for a mint admission will reject. To keep re-wrapping unlimited,
  release ERC-20 from custody instead of minting (not implemented in v1).
- The worker heartbeat (`HEARTBEAT_FILE`) carries `ok/failed/breaches`; a
  failing payout stays unhealthy across idle passes.
- `GET /metrics` publishes the same reconciliation state as alertable series:
  `asset_issuer_bridge_invariant_ok` (1 healthy, 0 breach, -1 probe unknown),
  `asset_issuer_bridge_paused`, `asset_issuer_bridge_pending_wrap_raw`,
  `asset_issuer_bridge_pending_unwrap_raw`, `asset_issuer_bridge_paid_unwrap_raw`,
  `asset_issuer_bridge_onchain_supply_raw`,
  `asset_issuer_bridge_erc20_custody_raw`,
  `asset_issuer_bridge_l1_custody_raw`, and
  `asset_issuer_bridge_failed_operations{kind="wrap|unwrap"}`. Unknown on-chain
  values are `NaN`, never 0. Alert on `invariant_ok != 1`,
  `l1_custody_raw < reserve - paid_unwrap + fee float`, a rising
  `failed_operations`, and `paused == 1` outside a planned window.
- The on-chain probe is **shared and cached** (`BRIDGE_PROBE_TTL_MS`, default
  15 s) across `/bridge/status`, `/health` and `/metrics`, with a single
  in-flight read. It performs three calls (`totalSupply`, `cap`,
  `l1CustodyBalance`); ERC-20 custody is a cheap ledger sum, so it no longer
  fans out one `balanceOf` per allocated deposit address. A suspected breach is
  re-read once per window, so a cached value cannot keep `/health` red after a
  wrap settles (or green after a real shortfall).

## 6. Pause, keys and incidents

- **Pause:** set `bridge.paused: true` in `ASSETS_JSON` (restart). `/assets`
  stops publishing the custody address, `/deposit-address` stops allocating,
  and the screen disables both actions. The executor leaves unpaid wrap/unwrap
  rows `pending` instead of failing them, so unpausing resumes work whose funds
  are already in custody; rows with a recorded payout still settle.
- **Mint key compromise:** revoke `MINTER_ROLE` from the Safe, pause the bridge,
  reconcile `totalSupply` against the ledger, rotate to a new HSM address.
- **L1 custody compromise:** pause, move the remaining custody, rotate
  `l1CustodyAddress`/`redemptionAddress` together, re-derive per-user addresses
  only if the xpub is also rotated, and reconcile.
- **Stuck wrap:** the L1 funding is visible at the custody address; re-submit
  the same signed intent (same funding outpoint) after the output confirms.
  A recorded `payout_ref` means the mint ran — verify the receipt, do not mint
  again.
- **Stuck unwrap:** the ERC-20 is in custody. A recorded L1 `payout_ref` is
  re-verified; an ambiguous signer call requires chain reconciliation before
  `requeue(..., {force:true})`.
- **Out-of-range manual transfer (below `minUnwrapRaw` or above
  `maxUnwrapRaw`):** the scanner records the `unwrap` but the executor leaves
  the row `pending` (a `BridgeDeferredError`, counted as skipped) instead of
  failing it, because there is no automatic ERC-20 return and the tokens are
  already in the per-user address. Reconcile manually: read the row's
  `ref.txHash`/`logIndex` on Ethereum, decide whether to (a) temporarily widen
  the limits, restart the issuer, let the row settle, then restore the limits;
  or (b) return the ERC-20 from the per-user address using the issuer xprv
  (`DEPOSIT_XPRV`, cold/HSM path) and mark the row **refunded** with
  `node dist/cli.js refund <operationId>` (or `REFUND_OPERATION_ID=<id>` with
  the same command). The refund is terminal, requires a `pending`/`failed`
  unwrap with no payout reference and no signer attempt, and removes the row
  from both claimable work and ERC-20 custody, so a later limit change cannot
  pay the L1 leg after the token was returned. Record the decision on the
  operation. Never mark it completed without a confirmed L1 payout.
- **Spent-output proofs:** if a wrap is re-verified after custody spent its
  funding output, the history read still returns the output with `spent:true`
  and the wrap proceeds. Do not "fix" a `spent:true` proof by re-sending L1 BIG;
  check the custody history first.

## 7. Launch checklist

1. `cd contracts && forge test` green; deploy on Sepolia; verify the source.
2. Set `BIG_ADMIN` (Safe) and `BIG_MINTER` (HSM/MPC), cap `10^17` raw. Confirm
   `/bridge/status` reports `contractCapRaw` equal to `configuredSupplyCapRaw`
   (or the config lower) and `invariant.capConsistent:true`.
3. Seed L1 test BIG at the custody address, plus `l1FeeFloatRaw`.
4. Configure a Test issuer with `bridge`, `BRIDGE_LIVE=1`, `ALLOW_LIVE_TREASURY=1`
   and a test `TREASURY_RELEASE_COMMAND`/`L1_MINT_COMMAND`.
5. Run one 1-BIG wrap and one 1-BIG unwrap; confirm reserve/supply moves exactly
   once, the mint/payout receipts are finalized, `/bridge/status` agrees, and
   `wrapHeadroomRaw` decreases by the minted amount. Confirm a failed probe
   disables both wallet actions (no L1 payment / no ERC-20 transfer).
6. During the unwrap, spend the paid L1 output (or drive a second unwrap from
   the same custody account) and confirm the proof still settles from history.
7. Spend a wrap funding output from custody before the worker re-verifies it;
   confirm the wrap still mints from the historical output.
8. Verify a mint to a per-user address creates **no** unwrap and does **not**
   count as `erc20CustodyRaw`.
9. Mainnet: deploy from the Safe, grant the minter, update `ASSETS_JSON` and the
   issuer env, seed the reserve, then set `BRIDGE_LIVE=1`.
10. Runbook owners for the mint key, L1 custody key and the pause switch must be
    named before enabling mainnet.

## 8. Deployment evidence

No Sepolia or mainnet deployment is recorded in this checkout. Fill one row per
environment before enabling it, and keep the source verification link and the
signer kind (local / HSM / MPC command) with the deployment record:

| Network | BIG.eth | Admin (Safe) | Minter | Cap (raw) | Source verified | Signer |
|---|---|---|---|---|---|---|
| Sepolia | _not deployed_ | — | — | — | — | — |
| Mainnet | _not deployed_ | — | — | — | — | — |

The issuer only knows **how** to call a `treasury-mint` / `treasury-release`
command (`docs/issuer-hsm-adapter.md`); the production HSM/MPC adapter is
operator-supplied and is not part of this repository. A Sepolia rehearsal needs
either that adapter or a test-only command that implements the same stdin/stdout
protocol and dedupes on `operationId`.

### Local verification (2026-11-29)

These prove the code path, **not** a deployment. AC-2 and the live
wrap/unwrap/pause/restart checks (AC-16–21) remain operator steps with real
keys and a deployed contract.

| Check | Result |
|---|---|
| `services/asset-issuer`: `npx tsc --noEmit` | clean |
| `services/asset-issuer`: `npx vitest run` | 297 passed / 0 failed (23 files) |
| `expo-app`: `npx tsc --noEmit` | clean |
| `expo-app`: `npx vitest run sources/lib sources/services sources/components` | 575 passed / 3 skipped; 2 unrelated `walletFile` browser tests fail in this container with `URL is not a constructor` (file untouched) |
| `contracts`: `forge test` / `forge fmt --check` | 8/8 passed; format clean |
| `pg-smoke.ts` | not run (no PostgreSQL service in this environment) |
| Playwright `big-bridge.spec.ts` (fresh `EXPO_PUBLIC_E2E_AUTOCONFIRM=1` web export) | 14/14 passed |
| Playwright `ethereum.spec.ts` (same export, regression) | 38/38 passed |
| Sepolia/mainnet deploy, HSM adapter, funded wrap/unwrap | **not evidenced** |

The suites cover the review fixes: live `/bridge/status` gating in both send
paths (`invariant.ok`, `probeError`, pre/post confirm sheet), a published
`wrapHeadroomRaw` preflight against the cumulative contract cap, `capConsistent`
on `/health`, failed bridge rows excluded from healthy in-flight sums, a
terminal `refunded` status excluded from claims/custody, and the wallet's
display-unit rendering. They also keep the earlier spent-proof, liquid-custody
and `cap()` admission coverage (`l1.read.test.ts`, `l1.test.ts`, `bridge.test.ts`,
`cli.test.ts`, `big-bridge.spec.ts`).

## 9. Known limitations

- Custodial trust: the issuer can mint up to the cap, and the L1 custody key can
  move the reserve. On-chain cap + HSM policy + alerts are the mitigations.
- No user freeze in v1; an operator pause stops new work.
- **Unwrap pays the EC L1 account, which Spot does not spend from.** Unwrap must
  pay an address the issuer can verify by pubkey hash, so the wallet derives the
  EC key's base58 L1 address. Spot order placement signs only with the primary
  Bigt-Ai key (see `docs/big-ethereum-bridge.md` §2 and `AGENTS.md`), so after an
  unwrap the native BIG is spendable from Payment but not directly from Spot.
  Move it to the trading account with Payment until Spot supports selecting the
  EC key, or add that selection as a follow-up.
- Wallet amounts are displayed in whole BIG / ETH. The form, limits, balances,
  bridge status and fee ceiling all go through the display formatter; raw
  smallest units remain internal (API payloads and ledger math).
- Native ETH deposits are not discovered by a JSON-RPC node; this runbook is
  about BIG only.
- Sepolia `BRIDGE_LIVE` is still an explicit operator step; the app shows
  "unavailable" until the issuer publishes a ready bridge.
- A wrap is only recorded when its signed intent arrives. An L1 payment to the
  custody address without a matching intent is not auto-detected; reconcile the
  custody balance and refund or record it manually.
