# HSM/MPC signer adapter

The issuer can move every value-bearing signature out of the Node process. The
service talks to a **command** over stdin/stdout and never sees key material; a
missing or malformed response fails closed.

This replaces:

| Operation | Local fallback | HSM/MPC |
|---|---|---|
| L1 reissue + pay | `L1_ISSUER_KEY` in the worker | `L1_SIGNER=command` + `L1_MINT_COMMAND` |
| Deposit sweep signing | `DEPOSIT_XPRV` in the sweep job | `SWEEP_SIGN_COMMAND` |
| Redemption release | `RefusingTreasury` | `TREASURY_RELEASE_COMMAND` + `ALLOW_LIVE_TREASURY=1` |

The local paths are for Testnet/small float. In command mode there is **no L1
key, xprv, or custody key in the service environment** (only the command path).
Redemption *verification* is not a signing operation: it reads the redemption
address's outputs through the node's public API (`src/l1.read.ts`), so command
mode can still accept and settle a redemption without `L1_ISSUER_KEY`.

## Configuration

```text
L1_SIGNER=command | local | refusing   (default: command if L1_MINT_COMMAND,
                                        else local if L1_ISSUER_KEY, else refusing)
L1_MINT_COMMAND=/usr/local/bin/l1-mint
SWEEP_SIGN_COMMAND=/usr/local/bin/sweep-sign
TREASURY_RELEASE_COMMAND=/usr/local/bin/treasury-release
ALLOW_LIVE_TREASURY=1                  (required to use the treasury command)
SIGNER_TIMEOUT_MS=30000
```

`SIGNER_TIMEOUT_MS` must be shorter than the worker’s `STALE_CLAIM_MS`.
Local issue/pay calls use the same deadline across all L1 HTTP requests,
including signature polling and reading the response body. A timeout after
submission is ambiguous: reconcile the operation before retrying it.
The supported timeout range starts at 1 ms; signature polling sleeps are
abortable too. Set a practical deadline that covers the normal multisign round.

The runtime image includes `webapp/native/relay-ca/relay-ca.crt`. Issuer L1
POSTs to **https://92.5.34.128** verify against that CA (including IP SAN
validation); other origins use normal Node TLS verification. When running
from source against that relay, set `L1_RELAY_CA_FILE` to the PEM path.
Do not install this relay CA process-wide or disable certificate verification.

Signer payout hashes are journaled in `payout_receipts`, including late
responses. Worker `failed` counts failed operations and operations with a
receipt that differs from the accepted payout, once per operation. It is
`null` when a pass crashes before the count is available. Reconcile conflicting
receipts against the chain before requeueing; another successful payout does
not clear an unrelated failure.

The sweep still needs `ALLOW_LIVE_SWEEP=1`; the mint still needs
`ALLOW_LIVE_L1=1`. Those gates are unchanged — the command is an additional
requirement, not a replacement.

## Protocol

One JSON object on stdin, one JSON object on stdout, exit code 0. Anything else
is an error. No shell is involved: the command is executed directly with no
arguments, so paths and arguments are fixed by the deployment.

### `sweep-sign`

```json
{
  "op": "sweep-sign",
  "address": "0x…",
  "addressIndex": 7,
  "chainId": "1",
  "nonce": "3",
  "maxPriorityFeePerGas": "1000000000",
  "maxFeePerGas": "3000000000",
  "gasLimit": "65000",
  "to": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  "data": "0xa9059cbb…"
}
```

Response:

```json
{ "rawTransaction": "0x02…", "signer": "0x…" }
```

The service verifies that `signer` equals the allocated address, that the raw
transaction is type-2, and only then broadcasts it.

### `l1-mint-issue`

```json
{ "op": "l1-mint-issue", "assetId": "usdt", "amountRaw": "100000000", "operationId": "op_…" }
```

Response:

```json
{ "txHash": "…" }
```

Reissues the token to the issuer wallet. The command owns the token id and the
signer set/threshold. `operationId` is the service's operation row: the command
**must** persist it and return the **same** issuance transaction for a repeated
call, so a retry after a crash cannot reissue. The service stores this hash as
`operations.issuance_ref` before asking for the payment step.

### `l1-mint-pay`

```json
{ "op": "l1-mint-pay", "assetId": "usdt", "account": "<base58 L1>", "amountRaw": "100000000", "operationId": "op_…" }
```

Response:

```json
{ "txHash": "…" }
```

Waits until the issuance is solid (drain the node's pending token signatures if
needed), then pays the holder. Dedupe on `operationId` and return the original
payment transaction on a retry. Splitting the two steps is what lets the service
retry a failed payment without reissuing; a `l1-mint-issue` that succeeded but
was not reported is ambiguous, so the service refuses an ordinary requeue of
that operation.

If a deployment still runs the old single `l1-mint` command, it must implement
these two operations before upgrading the issuer image.

### `treasury-release`

```json
{ "op": "treasury-release", "assetId": "usdt", "account": "<base58 L1>", "destination": "0x…", "externalRaw": "2000000", "operationId": "op_…" }
```

Response:

```json
{ "txHash": "0x…" }
```

`destination` is the address the holder **signed** in `/redeem-intents`; pay
exactly it, never the L1 account or another DB-supplied address. The L1 return
that backs the release has already been verified by the service. Like the mint
commands, it must dedupe on `operationId` and return the original transaction on
a retry. Keep `ALLOW_LIVE_TREASURY` off until the approval policy exists above
the signer.

### `treasury-mint`

Wrap (L1 BIG -> BIG.eth): mint the bridge ERC-20 to the destination the holder
signed. The service has already verified a confirmed L1 BIG output at the
custody address and its memo.

```json
{ "op": "treasury-mint", "assetId": "big", "destination": "0x…", "externalRaw": "1000000", "operationId": "op_…" }
```

Response:

```json
{ "txHash": "0x…" }
```

`destination` is the signed EVM recipient; mint **exactly** `externalRaw` (6
decimals for BIG) and nothing else. The HSM address must hold `MINTER_ROLE` on
the deployed `BigtAiToken`, and the command must dedupe on `operationId` so a
retry after a lost response returns the original transaction instead of minting
twice. `payout_ref` is persisted before settlement, so a later pass only
re-verifies the receipt.

## Wrapper shape

A command is a small executable that reads stdin and calls the vendor CLI:

```bash
#!/usr/bin/env bash
set -euo pipefail
payload="$(cat)"
# Parse op + fields, enforce policy, call the HSM/MPC CLI, print one JSON object.
exec /opt/vendor/bin/sign <<<"$payload"
```

Do not put secrets in the JSON, argv, or logs. The service caps stdout at 1 MB,
stderr at 8 KB, and kills the child after `SIGNER_TIMEOUT_MS`.

## What the service validates

- non-empty command output and valid JSON;
- `sweep-sign`: `rawTransaction` starts with `0x02`, `signer` matches the
  allocation;
- `l1-mint-issue` / `l1-mint-pay` / `treasury-release` / `treasury-mint`:
  non-empty `txHash`;
- non-zero exit, timeout, or an over-size response fails the operation.

## Still required on the signer side

1. **M-of-N** — a single command process must not be able to mint alone; the
   threshold lives in the HSM/MPC policy or an approval service.
2. **Caps** — enforce `maxSupplyRaw` / `maxMintRaw` at the signer as well as in
   the service.
3. **Redemption destination** — verify the L1 account ↔ Ethereum address binding
   and the approval before signing a release.
4. **Nonce authority** — if several signer instances can sign sweeps, serialise
   nonce allocation at the signer; the current sweeper uses `pending` from one
   RPC.

## Tests

`services/asset-issuer/test/signers.test.ts` covers local signing, the command
payloads/responses, non-type-2 rejection and the missing-signer case. The
sweeper tests inject a signer and assert the address check before broadcast.

---

**See also:** [`issuer-key-risk-review.md`](./issuer-key-risk-review.md),
[`usdt-issuer-deposit-withdraw.md`](./usdt-issuer-deposit-withdraw.md),
`services/asset-issuer/src/signers.ts`.
