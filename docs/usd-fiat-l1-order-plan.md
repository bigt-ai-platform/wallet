# USD fiat on-ramp into `L1-order` — bank + instant rails

**Status: issuer + wallet code implemented, 2026-12-12.** **PayPal has been
retired:** the instant rail is now Stripe only (card, Google Pay, Apple Pay, and
a generic `stripe` hosted-checkout method that can show dashboard-enabled
methods such as WeChat Pay/Alipay). The historical provider sections below
still describe the original dual-provider plan. The issuer now has
`POST /deposit-intents`, `POST /bank-deposits`, `POST /payment-intents`,
`GET /payment-intents/:id`, `GET /payment-methods` and signed
`/webhooks/stripe`; the wallet has `/usd-deposit` with bank reference and Stripe
hosted checkout. USD-X token issuance, real provider keys, KYC and the
prefunded float are operational/compliance steps still required before
production. This document extends
[`external-assets-order-trade.md`](./external-assets-order-trade.md) with the
concrete USD funding paths: bank wire and Stripe (card / Google Pay / Apple Pay /
generic Stripe checkout). The trading, market and token-issuance design stays in that
document; the operations runbook stays in
[`external-assets-operations.md`](./external-assets-operations.md).

**Review fixes (2026-12-20).** The settlement worker now re-verifies fiat
deposits from their durable bank or provider rows (`payments/depositVerifier.ts`)
instead of requiring an Ethereum RPC client, so a bank/card/Stripe-only
deployment can mint; EVM deposits still fail closed without an on-chain
verifier, and a payment refunded/disputed before settlement cannot mint.
Instant card/Stripe methods are refused for non-bank assets and omitted from
`/assets` when empty. Checkout return/cancel URLs are issuer-owned defaults
(`/usd-deposit?status=return|cancel`) and client-supplied values are ignored.
USD amount parsing accepts commas only as valid thousands grouping (`1,000.25`),
never comma-decimal input. Explicit `depositSources` must include the asset's
primary rail and cannot repeat a non-EVM kind. `/deposits` accepts an optional
`chain` filter, which the EVM deposit page uses so USD-X bank/card rows do not
appear as EVM deposits; that page also shows the selected rail's L1 token
balance (USD-X for USDC) and applies the Settings minimum only to USDT. The
wallet remembers the active hosted-checkout intent and re-reads its status after
a return, reload or foreground resume, treating `expired` as failed.

**Alternative — use a licensed PSP/e-wallet instead of issuing USD-X:** see
[`binance-style-usd-fiat-wallet-plan.md`](./binance-style-usd-fiat-wallet-plan.md).
It replicates Binance's BPay Global model (SWIFT, card, Apple Pay, Google Pay,
regulated USD e-wallet) and explains when to list a third-party stablecoin
instead of issuing your own token.

---

## 1. Goal and scope

A user can fund the USD representation on `L1-order` (`USD-X`; the registry
symbol stays `USD`, displayed as `USD · L1-order`) and trade it on the order
book:

- **Bank wire** — a USD wire to a segregated reserve account, credited after a
  matched statement line.
- **Card / Google Pay / Apple Pay** — an instant USD-X purchase through a hosted
  Stripe checkout. Google Pay is a wallet that tokenizes a card; Stripe is the
  processor.
- **PayPal** — an instant USD-X purchase through a hosted PayPal checkout,
  captured and verified server-side.

“Instant” is a risk decision, not an API property: a card payment can be
charged back, a bank wire cannot. Instant minting is therefore backed by a
**pre-funded USD float** and a **chargeback reserve** (§6), with KYC and limits.

### In scope

- USD-X issuance on `L1-order` (the token already planned in
  `external-assets-order-trade.md`).
- Bank-deposit intake, reference matching and reserve credit.
- Payment intents, hosted checkout, provider webhooks, idempotent credit and
  minting.
- Wallet deposit method picker and status.
- KYC/fraud/chargeback controls required to make instant minting safe.
- Optional direct **USDC (ERC-20) rail**: a second funding source on the same
  `usd` asset (`depositSources`), so a user can send USDC on Ethereum to a
  per-user issuer address (for example fiat USD -> Binance -> USDC -> withdraw
  ERC-20). The watcher credits the USD reserve 1:1 and mints USD-X; the pinned
  contract is part of issuer config, and per-user addresses attribute
  exchange-origin withdrawals. The reserve is then USDC-backed as well as bank
  USD-backed, which the attestation must disclose. Config example:
  `deploy/env.issuer.example` (`depositSources`).

### Out of scope

- USD-X redemption/off-ramp. The current `Treasury` adapter and payout verifier
  are EVM-shaped; a bank/card payout adapter is a separate project. Do not
  publish a `redemptionAddress` for USD-X until it exists.
- Merchant checkout/invoicing (see §17 for the extra pieces).
- Crypto on-ramp partner integration as the primary path. The provider
  abstraction supports it, and §15 explains when to use it instead of direct
  Stripe/PayPal.

---

## 2. What exists today

| Piece | State |
|---|---|
| `USD` registry entry | `expo-app/sources/lib/externalAssets.ts` — `orderTrading.enabled = true`, **no `l1TokenId`** |
| USD markets | `expo-app/sources/lib/markets.ts` — `ETH/USD`, `GOLD/USD` |
| Issuer config | `services/asset-issuer/src/config.ts` — USD row with `depositKind: 'bank'`, 6 decimals, caps; **no token id, signers or policy** |
| Issuer API | `/assets`, `/balances`, `/statement`, `/deposits`, `/mint-requests`, `/redeem-intents` |
| Wallet deposit UI | `/deposit` is EVM/USDT-only; `/external-asset` shows bank instructions + a client-generated reference behind manual distributor settings |
| L1 issuance tool | `../blockchain/helper/prod/asset-issue.sh` — create / sign / mint / policy / show |
| PayPal client | `services/p2p-verify/src/paypal.ts` — OAuth, capture lookup, webhook signature check, capture verification, payout. Operator CLI only today |
| Hosted browser | `expo-app` already depends on `expo-web-browser`; the app scheme is `bigtai` (`app.config.js`) |

### The real gaps

1. **USD-X is not issued.** No canonical `l1TokenId` in the issuer config or the
   wallet registry, so there is no USD token the order book can escrow.
2. **No bank-deposit intake.** The issuer has no route/CLI/table for “this wire
   arrived, credit account A”. `POST /mint-requests` is operator-only and assumes
   the reserve is already credited.
3. **The current deposit reference cannot be resolved server-side.**
   `buildDepositReference()` produces `USD-<last6-of-account>-<nonce>`; the issuer
   cannot reverse it to an account. It must become a server-issued reference
   stored with the account.
4. **No payment-provider layer.** No Stripe, no hosted checkout, no payment
   intents, no webhook intake.
5. **The consumer UX is wrong.** USD bank deposits live on `/external-asset`,
   which needs manual API/token/account configuration and is not a
   coin → method → checkout flow.
6. **Fake USD risk.** `expo-app/sources/lib/issuerQuote.ts` only requires
   canonical token ids for `USDT`. Once USD-X is tradable, a same-named impostor
   could become the market quote unless USD/GOLD are added to the
   canonical-only set.
7. **Policy friction.** The design says USD-X uses an on-chain
   `StablecoinPolicy` allowlist. If every depositor must be added before minting,
   the deposit stays pending until a policy transaction is batched.

---

## 3. Target flows

### 3.1 Bank wire

```text
Wallet (L1 account A)
  │  POST /deposit-intents { assetId: "usd", account: A }
  ▼
Issuer stores { reference R, account A, asset usd, expiresAt }
  │  returns bank details + R
  ▼
User wires USD $X to the segregated reserve account, reference = R
  │
  ▼
Bank statement / API / operator CSV
  │  match R -> account A
  ▼
POST /bank-deposits (operator-authenticated, idempotent on bankTxId)
  │  atomic: insert bank_deposits + credit USD reserve + create pending deposit op
  ▼
Issuer executor
  │  L1 issue USD-X -> pay account A (after L1 signatures/finality)
  ▼
Wallet polls /deposits -> pending -> credited
```

### 3.2 Card / Google Pay / Apple Pay

```text
Wallet /deposit -> USD -> Card / Google Pay
  │  POST /payment-intents { assetId: "usd", account: A, amount, method }
  ▼
Issuer creates Stripe Checkout Session
  │  returns checkoutUrl
  ▼
System browser / Custom Tab (expo-web-browser)
  │  card, Google Pay or Apple Pay; 3DS/SCA when required
  ▼
Stripe webhook -> issuer
  │  verify signature, re-fetch PaymentIntent
  │  verify amount / currency / account / not disputed or refunded
  ▼
Issuer ledger -> mint USD-X from the pre-funded float (or wait for settlement)
  ▼
Wallet polls /payment-intents/:id -> processing -> succeeded
```

### 3.3 PayPal

```text
Wallet /deposit -> USD -> PayPal
  │  POST /payment-intents { ..., method: "paypal" }
  ▼
Issuer creates PayPal Order -> approval link
  ▼
PayPal checkout (browser)
  │  user approves
  ▼
Issuer captures the order server-side
  │  or PayPal webhook PAYMENT.CAPTURE.COMPLETED
  ▼
Issuer verifies the capture with PayPal REST
  │  COMPLETED + exact amount + USD + account metadata
  ▼
Issuer ledger -> mint USD-X from the float
```

The **webhook/re-fetch is the source of truth**. The browser return URL only
navigates back; it must never credit anything by itself.

---

## 4. Provider model

Google Pay is not a separate processor. It is a wallet in front of a card, and
the card is charged by the payment service provider. The real integrations are:

| UI option | Provider | What happens |
|---|---|---|
| Card | Stripe | PaymentIntent / Checkout; 3DS/SCA; Radar fraud rules |
| Google Pay | Stripe | Google Pay tokenizes the card, Stripe charges it |
| Apple Pay | Stripe | Same model on iOS |
| PayPal | PayPal | Orders v2 / Checkout; capture verified server-side |
| Bank transfer | Bank rail | Wire/statement flow, not instant |

Use **hosted checkout** for v1:

- It keeps the app out of PCI scope: no card data in the wallet.
- It supports Google Pay/Apple Pay without depending on the Android WebView’s
  Payment Request API, which is unreliable in a Capacitor shell.
- The issuer creates a session/intent and returns a URL; the app opens it with
  `expo-web-browser`.
- A native Stripe Payment Element (and a native Google Pay plugin) can be added
  later if the product needs an in-app sheet.

### Provider selection

Start with Stripe for cards/wallets and PayPal as a second provider. Both
restrict crypto/stablecoin sales in some jurisdictions, so provider approval is
a **gating item** (§15). If neither approves the product, use a licensed on-ramp
(e.g. MoonPay/Transak/Ramp or Stripe Crypto Onramp where eligible) behind the
same `PaymentProvider` interface.

---

## 5. Issuer integration points

The issuer service (`services/asset-issuer`) is the right home for provider
secrets and webhooks. The wallet must never hold a Stripe secret or a PayPal
client secret.

### New `services/asset-issuer/src/payments/` module

| File | Purpose |
|---|---|
| `provider.ts` | `PaymentProvider` interface and shared status/amount types |
| `stripe.ts` | Stripe Checkout/PaymentIntent, webhook signature, retrieve, refund |
| `paypal.ts` | PayPal Orders/capture, webhook signature, verify capture. Reuse `services/p2p-verify/src/paypal.ts`; extract the standalone client into a shared `services/payments` or `packages/payments` module so the issuer does not depend on `mobile-control` |
| `registry.ts` | Enabled providers from env; fail closed when keys are absent |
| `amount.ts` | Decimal/cents ↔ 6-decimal raw conversion, currency checks |
| `service.ts` | Intent creation, webhook processing, settlement, dispute handling |

Environment:

```text
PAYMENTS_LIVE=1                  # operator gate; without it providers are not advertised
STRIPE_SECRET_KEY=...
STRIPE_WEBHOOK_SECRET=...
STRIPE_PUBLISHABLE_KEY=...       # only if a later in-app Payment Element needs it
PAYPAL_CLIENT_ID=...
PAYPAL_SECRET=...
PAYPAL_WEBHOOK_ID=...
PAYPAL_MODE=sandbox|live
PAYMENT_INSTANT_MAX_RAW=...      # hard ceiling per payment, independent of KYC
PAYMENT_FLOAT_MIN_RAW=...        # auto-pause instant below this coverage
```

The app’s `EXPO_PUBLIC_ISSUER_API_TOKEN` is in the bundle; it must not be able to
create refunds, see provider secrets, or bypass KYC. Provider routes that move
money out stay operator-only.

---

## 6. Instant credit policy

### 6.1 Do not mint against an unsettled card receivable

A card capture is not settled cash. For instant UX, use a **pre-funded float**:

- The issuer keeps a USD balance at the bank/PSP.
- An instant-eligible payment increments `reserve_raw` and mints USD-X
  immediately from that float.
- When Stripe/PayPal settles, the float is replenished; the ledger is not
  credited a second time.
- Keep a separate **chargeback reserve** (for example 5–10% of instant volume,
  capped) and monitor it daily.

This keeps the DB invariant `supply_raw <= reserve_raw` true without counting an
unsettled receivable at full value. `reserve_raw` is the accounting backing for
all issued USD-X (bank cash + provider available balance + eligible
receivables); the **instant limit** is driven by the liquid part, not the full
reserve, because an unsettled receivable can back existing supply but cannot
fund a new instant mint. `/health` additionally checks liquid coverage:

```text
liquid_float + eligible_settlements >= instant_outstanding + chargeback_reserve
```

If coverage is below 1.0, pause instant minting and fall back to
settlement-delayed minting. Do not fail the user’s payment.

### 6.2 KYC tiers and limits

| Tier | KYC | Instant limit | Mint timing |
|---|---|---|---|
| Unverified | none | card/PayPal disabled; bank wire only | bank wire only |
| Verified | KYC + sanctions | e.g. $100–$500/day | instant from float |
| Enhanced | full KYC + source of funds | e.g. $1k–$10k/day | instant from float |
| High-risk / large | manual review | case-by-case | after settlement |

The exact numbers are product/risk policy and must be configurable. A payment
above the instant limit goes to `processing` and mints after the provider
settlement, never to `failed` solely because it is large. The issuer fails
closed: without a KYC/risk hook a captured payment stays `processing` until an
operator calls `POST /payment-intents/:id/settle`; the demo-only
`PAYMENT_INSTANT_UNVERIFIED=1` bypass must never be set in production.

### 6.3 Fees

Store and display four amounts:

- `amount_raw` — credit value before the Stripe processing fee.
- `fee_raw` — platform fee, deducted from `amount_raw`.
- `provider_fee_raw` — Stripe's processing fee, grossed up and **added on top**
  and paid by the customer. `charge_raw = amount_raw + provider_fee_raw` is the
  total charged by Stripe (legacy rows have no provider fee, so `charge_raw =
  amount_raw`).
- `net_raw` — `amount_raw - fee_raw`, the USD-X minted.

The provider fee is grossed up so the issuer still receives the full
`amount_raw` after Stripe deducts its fee:

```
provider_fee_raw = ceil((amount_raw_cents + fixed_cents) * 10000 / (10000 - bps)) - amount_raw_cents
```

Configured by `PAYMENT_PROVIDER_FEE_BPS_<METHOD>` (defaults 350 for cards/wallets,
500 for generic Stripe) and `PAYMENT_PROVIDER_FEE_FIXED_RAW` (default 300000 =
$0.30); set both to 0 to absorb the fee. Defaults cover Stripe's EUR processing
fee plus 2% USD->EUR conversion. Example: $100.00 credit, 3.5% + $0.30 ->
Stripe charges $103.94, the platform fee is $2.90, and the user receives
97.10 USD-X; the issuer nets $100.00 after Stripe's fee. The wallet previews the
platform fee, Stripe fee, total charged and net from `/payment-methods`, and the
webhook verifies the captured amount against `charge_raw`. Do not mint the gross
amount.

### 6.4 Refunds and chargebacks

- `charge.refunded` / PayPal refund → freeze or burn the USD-X before it is
  traded; if already traded, record the loss and apply the collection policy.
- `charge.dispute.created` / PayPal `DENIED` → mark the intent `disputed`, place
  an account hold, and open an operator case.
- Keep instant card funds subject to a holding period before any future
  redemption/off-ramp.
- Never let a disputed payment silently reduce supply after the user traded;
  the loss is an issuer/risk event, not a ledger edit.

---

## 7. Data model

Add these tables to `services/asset-issuer/schema.sql`. The file is re-applied to
existing databases, so every statement must be idempotent (`IF NOT EXISTS`,
`ADD COLUMN IF NOT EXISTS`).

### 7.1 Payment intents

```sql
CREATE TABLE IF NOT EXISTS payment_intents (
    id                TEXT PRIMARY KEY,
    account           TEXT NOT NULL,
    asset_id          TEXT NOT NULL REFERENCES assets (asset_id),
    provider          TEXT NOT NULL CHECK (provider IN ('stripe', 'paypal')),
    method            TEXT NOT NULL CHECK (method IN ('card', 'google_pay', 'apple_pay', 'paypal')),
    amount_raw        NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    fee_raw           NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (fee_raw >= 0),
    net_raw           NUMERIC(38, 0) NOT NULL CHECK (net_raw > 0),
    currency          TEXT NOT NULL CHECK (currency = 'USD'),
    status            TEXT NOT NULL CHECK (status IN (
                          'created', 'requires_action', 'processing', 'succeeded',
                          'failed', 'refunded', 'disputed', 'expired')),
    provider_intent_id TEXT,
    provider_charge_id TEXT,
    checkout_url      TEXT,
    risk_tier         TEXT,
    kyc_required      BOOLEAN NOT NULL DEFAULT FALSE,
    instant           BOOLEAN NOT NULL DEFAULT FALSE,
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    operation_id      TEXT REFERENCES operations (id),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at        TIMESTAMPTZ,
    CONSTRAINT payment_intent_net CHECK (net_raw + fee_raw = amount_raw)
);

CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_provider_id
    ON payment_intents (provider, provider_intent_id)
    WHERE provider_intent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS payment_intents_account_created
    ON payment_intents (account, created_at DESC);

CREATE INDEX IF NOT EXISTS payment_intents_status_created
    ON payment_intents (status, created_at);
```

A client retry is idempotent through a separate `idempotency_key` column (or a
unique partial index on `metadata->>'idempotencyKey'`); do not rely on the
provider idempotency key alone.

### 7.2 Provider events

```sql
CREATE TABLE IF NOT EXISTS payment_events (
    id                 BIGSERIAL PRIMARY KEY,
    provider           TEXT NOT NULL CHECK (provider IN ('stripe', 'paypal')),
    provider_event_id  TEXT NOT NULL,
    event_type         TEXT NOT NULL,
    payload            JSONB NOT NULL,
    signature_ok       BOOLEAN NOT NULL,
    received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at       TIMESTAMPTZ,
    error              TEXT,
    UNIQUE (provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS payment_events_unprocessed
    ON payment_events (received_at)
    WHERE processed_at IS NULL;
```

Webhooks are stored before processing, so a crash/replay is auditable and the
unique `(provider, provider_event_id)` makes a duplicate delivery a no-op.

### 7.3 Float and settlement tracking

```sql
CREATE TABLE IF NOT EXISTS payment_float (
    provider               TEXT PRIMARY KEY CHECK (provider IN ('stripe', 'paypal')),
    available_raw          NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (available_raw >= 0),
    pending_raw            NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (pending_raw >= 0),
    chargeback_reserve_raw NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (chargeback_reserve_raw >= 0),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payment_settlements (
    id                     TEXT PRIMARY KEY,
    provider               TEXT NOT NULL CHECK (provider IN ('stripe', 'paypal')),
    provider_settlement_id TEXT NOT NULL,
    amount_raw             NUMERIC(38, 0) NOT NULL CHECK (amount_raw >= 0),
    currency               TEXT NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'failed')),
    settled_at             TIMESTAMPTZ,
    raw                    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, provider_settlement_id)
);
```

The provider balance is also read from the provider API; these rows are the
audit trail and the source for reconciliation, not a replacement for the bank/PSP
statement.

### 7.4 Disputes and holds

```sql
CREATE TABLE IF NOT EXISTS payment_disputes (
    id                  TEXT PRIMARY KEY,
    intent_id           TEXT NOT NULL REFERENCES payment_intents (id),
    provider_dispute_id TEXT NOT NULL,
    amount_raw          NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    status              TEXT NOT NULL CHECK (status IN ('open', 'won', 'lost', 'closed')),
    reason              TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider_dispute_id)
);

CREATE TABLE IF NOT EXISTS account_holds (
    id         TEXT PRIMARY KEY,
    asset_id   TEXT NOT NULL REFERENCES assets (asset_id),
    account    TEXT NOT NULL,
    amount_raw NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    reason     TEXT NOT NULL,
    intent_id  TEXT REFERENCES payment_intents (id),
    status     TEXT NOT NULL CHECK (status IN ('active', 'released', 'captured')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS account_holds_active
    ON account_holds (asset_id, account)
    WHERE status = 'active';
```

A hold is a risk control, not a second ledger. The account’s available/pending
balance stays the on-chain/issuer ledger; a hold prevents the wallet from
spending/withdrawing the covered amount and is resolved by an operator.

### 7.5 Bank intake

```sql
CREATE TABLE IF NOT EXISTS deposit_intents (
    reference  TEXT PRIMARY KEY,
    asset_id   TEXT NOT NULL REFERENCES assets (asset_id),
    account    TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('open', 'used', 'expired')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS deposit_intents_open_account
    ON deposit_intents (asset_id, account)
    WHERE status = 'open';

CREATE TABLE IF NOT EXISTS bank_deposits (
    id             TEXT PRIMARY KEY,
    asset_id       TEXT NOT NULL REFERENCES assets (asset_id),
    bank_tx_id     TEXT NOT NULL,
    reference      TEXT REFERENCES deposit_intents (reference),
    account        TEXT,
    amount_raw     NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    currency       TEXT NOT NULL CHECK (currency = 'USD'),
    value_date     DATE,
    sender_name    TEXT,
    statement_hash TEXT,
    status         TEXT NOT NULL CHECK (status IN ('unmatched', 'matched', 'credited', 'rejected')),
    operation_id   TEXT REFERENCES operations (id),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (asset_id, bank_tx_id),
    CONSTRAINT bank_deposit_account_required CHECK (
        status IN ('unmatched', 'rejected') OR account IS NOT NULL
    )
);
```

`deposit_intents.reference` is the server-issued bank reference. It replaces the
client-generated `buildDepositReference()` for bank rails. The reference is
short enough for a bank field (for example `USD-7F3K9Q2M`) and unique. A wire
without a reference is stored `unmatched`; an operator may assign it, never an
automatic credit.

### 7.6 KYC

```sql
CREATE TABLE IF NOT EXISTS account_kyc (
    account           TEXT PRIMARY KEY,
    status            TEXT NOT NULL CHECK (status IN ('none', 'pending', 'verified', 'enhanced', 'rejected')),
    provider          TEXT,
    instant_limit_raw NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (instant_limit_raw >= 0),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

---

## 8. Provider interfaces

All provider code lives in the issuer. The wallet only receives a checkout URL or
a short-lived client secret; it never sees a secret key.

```ts
// services/asset-issuer/src/payments/provider.ts

export type PaymentProviderId = 'stripe' | 'paypal';
export type PaymentMethod = 'card' | 'google_pay' | 'apple_pay' | 'paypal';

export interface CreatePaymentIntent {
  /** Issuer id; carried in provider metadata for reconciliation. */
  intentId: string;
  account: string;
  assetId: string;
  amountRaw: bigint;
  feeRaw: bigint;
  netRaw: bigint;
  currency: 'USD';
  method: PaymentMethod;
  returnUrl: string;
  cancelUrl: string;
}

export interface CreatedPaymentIntent {
  providerIntentId: string;
  status: 'requires_action' | 'processing';
  checkoutUrl: string;
}

export interface ProviderIntentState {
  providerIntentId: string;
  status: 'requires_action' | 'processing' | 'succeeded' | 'failed' | 'refunded' | 'disputed';
  amountRaw: bigint;
  currency: string;
  metadata: Record<string, string>;
  chargeId?: string;
  refundedRaw?: bigint;
  disputed?: boolean;
}

export interface ProviderEvent {
  provider: PaymentProviderId;
  eventId: string;
  type: string;
  providerIntentId?: string;
  payload: unknown;
  signatureOk: boolean;
}

export interface ExpectedCapture {
  intentId: string;
  account: string;
  amountRaw: bigint;
  currency: 'USD';
}

export type CaptureVerdict =
  | { ok: true; chargeId: string; settledAt?: string }
  | { ok: false; reason: string; retryable?: boolean };

export interface PaymentProvider {
  readonly id: PaymentProviderId;
  readonly methods: readonly PaymentMethod[];
  createIntent(request: CreatePaymentIntent): Promise<CreatedPaymentIntent>;
  getIntent(providerIntentId: string): Promise<ProviderIntentState>;
  verifyWebhook(
    rawBody: Uint8Array,
    headers: Record<string, string | undefined>,
  ): Promise<ProviderEvent | null>;
  refund(providerIntentId: string, amountRaw: bigint, reason?: string): Promise<{ refundId: string }>;
  verifyCapture(
    providerIntentId: string,
    expected: ExpectedCapture,
  ): Promise<CaptureVerdict>;
}
```

### 8.1 Stripe adapter

- `createIntent` → `stripe.checkout.sessions.create` with
  `mode: 'payment'`, a single line item, `payment_intent_data.metadata:
  { intentId, account, assetId }`, `success_url`/`cancel_url`, and card wallets
  enabled. Google Pay/Apple Pay are shown by hosted Checkout when the Stripe
  account/domain supports them. The canonical `provider_intent_id` is the
  **PaymentIntent** id (the session's `payment_intent` field), not the Checkout
  Session id; keep the session id separately if support needs it.
- `getIntent` → retrieve the PaymentIntent, expand `latest_charge`; map
  `succeeded|processing|requires_action|failed`, `amount_received`, currency,
  `refunded`, `disputed`.
- `verifyWebhook` → `stripe.webhooks.constructEvent(rawBody, signature, secret)`;
  accept `checkout.session.completed`, `payment_intent.succeeded`,
  `charge.refunded`, `charge.dispute.created`, and settlement events.
- `refund` → `stripe.refunds.create({ payment_intent })`.
- `verifyCapture` → re-fetch at execution; require `status === 'succeeded'`,
  exact amount/currency, matching metadata, `refunded === false`, and no open
  dispute. A transport error is `retryable`.

### 8.2 PayPal adapter

Reuse the standalone client already in `services/p2p-verify/src/paypal.ts`
(`paypalConfig`, `paypalAccessToken`, `getCaptureStatus`,
`verifyWebhookSignature`, `verifyPaypalCapture`). Extract it into a shared
module rather than making the issuer depend on `mobile-control`.

- `createIntent` → `POST /v2/checkout/orders` with `intent: 'CAPTURE'`, purchase
  unit amount/currency, `custom_id: intentId`, return/cancel URLs. Return the
  `approve` link as `checkoutUrl`.
- `getIntent` → `GET /v2/checkout/orders/{id}`; after approval, capture with
  `POST /v2/checkout/orders/{id}/capture` (server-side), then read the capture.
- `verifyWebhook` → `verifyWebhookSignature` using
  `PAYPAL_WEBHOOK_ID`; accept `CHECKOUT.ORDER.APPROVED`,
  `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.REFUNDED`,
  `PAYMENT.CAPTURE.DENIED`.
- `verifyCapture` → `verifyPaypalCapture` with expected amount/currency; require
  `COMPLETED`.
- `refund` → `POST /v2/payments/captures/{captureId}/refund`.

### 8.3 Amount conversion

Provider amounts are not 6-decimal raw:

- Stripe uses integer minor units (cents). `raw = cents * 10_000n`.
- PayPal uses decimal strings. Parse to exactly 6 decimals; reject >6 decimals.
- Reject any currency other than `USD`.
- Never use a JS `number` for ledger math.

---

## 9. Issuer API

### 9.1 Wallet-facing

```text
POST /payment-intents
{
  "assetId": "usd",
  "account": "<L1 base58 address>",
  "amount": "100.00",
  "method": "card" | "google_pay" | "apple_pay" | "paypal",
  "idempotencyKey": "<client uuid>"
}
-> 201 {
  "intentId": "pi_...",
  "provider": "stripe" | "paypal",
  "method": "card",
  "amountRaw": "100000000",
  "feeRaw": "3200000",
  "netRaw": "96800000",
  "currency": "USD",
  "status": "requires_action",
  "checkoutUrl": "https://...",
  "expiresAt": "..."
}
```

Rules:

- `account` must be the wallet’s L1 account and pass the existing L1 address
  validation.
- `amount` is a decimal USD string; convert once with the 6-decimal parser.
- Enforce method enabled, min/max, KYC tier, instant limit and sanctions screen.
- Idempotency: a duplicate `idempotencyKey` returns the same intent; a duplicate
  provider webhook does not create a second deposit.

```text
GET /payment-intents/:id
-> {
  "intentId": "...",
  "status": "created|requires_action|processing|succeeded|failed|refunded|disputed",
  "amountRaw": "...",
  "feeRaw": "...",
  "netRaw": "...",
  "operationId": "op_...",
  "checkoutUrl": "...",
  "error": "..."
}
```

```text
POST /deposit-intents
{ "assetId": "usd", "account": "<L1 base58 address>" }
-> 201 {
  "reference": "USD-7F3K9Q2M",
  "instructions": "Bank transfer to the segregated USD reserve account ...",
  "expiresAt": "..."
}
```

The bank reference is created and stored server-side (`deposit_intents`); it is
not derived from the client. A repeated call for the same open `(asset, account)`
returns the existing reference. Only the operator bank-import path can consume
it.

```text
GET /payment-methods?assetId=usd&account=<l1>
-> {
  "methods": [
    { "method": "bank",       "instant": false, "min": "20",   "max": "100000", "feeBps": 0,   "providerFeeBps": 0,   "providerFeeFixedRaw": "0" },
    { "method": "card",       "instant": true,  "min": "5",    "max": "1000",   "feeBps": 290, "providerFeeBps": 350, "providerFeeFixedRaw": "300000" },
    { "method": "google_pay", "instant": true,  "min": "5",    "max": "1000",   "feeBps": 290, "providerFeeBps": 350, "providerFeeFixedRaw": "300000" },
    { "method": "stripe",     "instant": true,  "min": "5",    "max": "1000",   "feeBps": 290, "providerFeeBps": 500, "providerFeeFixedRaw": "300000" }
  ],
  "kyc": { "status": "verified", "instantLimitRaw": "500000000" }
}
```

`/assets` should publish a `depositMethods` block with the same data, so the
wallet can render the method picker from the issuer catalog without a separate
release.

### 9.2 Provider webhooks

```text
POST /webhooks/stripe
POST /webhooks/paypal
```

- Public routes: exempt from the wallet `Authorization` hook, but **only** if
  the provider signature verifies. A failed signature is `400` and is logged.
- Fastify must preserve the raw body for Stripe signature verification
  (`fastify-raw-body` or a scoped content-type parser). Paying a JSON-parsed
  body to `constructEvent` will fail.
- Store the event in `payment_events` before processing; respond `2xx` quickly
  and process idempotently. A duplicate `(provider, provider_event_id)` is a
  no-op.
- Never trust event ordering: re-fetch the provider intent/capture before
  crediting.
- Rotate webhook secrets with a dual-secret window; keep the old secret valid
  until the provider confirms the new endpoint.

### 9.3 Operator-facing

```text
POST /admin/payment-intents/:id/refund   # operator token
POST /payment-intents/:id/settle         # operator token; delayed/settlement mint
POST /bank-deposits                      # operator token; reference/account/amount
GET  /bank-deposits?status=unmatched
POST /admin/payment-disputes/:id/resolve
GET  /admin/payment-reconciliation
```

`POST /bank-deposits` (operator) must atomically insert the bank row, credit the
reserve and create the pending `deposit` operation. A dry-run mode prints
matched/unmatched/duplicate rows and changes nothing.

---

## 10. Executor integration

A successful card/PayPal payment creates an ordinary `deposit` operation:

```text
kind        = 'deposit'
asset_id    = 'usd'
account     = <L1 account>
amount_raw  = netRaw
l1_amount   = netRaw
ref.chain   = 'stripe' | 'paypal'
ref.tx_hash = providerIntentId / captureId
ref.logIndex= 0
external_ref= payment intent id
```

- `verifyDeposit` branches by asset rail:
  - bank → verify the `bank_deposits` row and amount/account;
  - Stripe → `PaymentProvider.verifyCapture` at execution;
  - PayPal → `verifyPaypalCapture` at execution.
- A provider API outage is `retryable`: keep the operation `pending`, do not
  fail it and do not mint.
- `executeMint` is unchanged: reserve capacity, issue USD-X, pay the holder,
  settle supply + holder balance.
- `listDeposits` already includes `deposit`, so card/PayPal/bank rows appear on
  `/deposits`.
- Extend `deferDeposits`/add a `PaymentDeferredError` so a PSP outage is handled
  like an RPC outage.

### Bank deposit path

Add `Store.creditBankDeposit(delta, bankDeposit)` (memory and Postgres) that in
one transaction:

1. inserts `bank_deposits` with `status = 'credited'`;
2. increments `reserves.reserve_raw` by `amount_raw`;
3. inserts the pending `deposit` operation with the bank reference as
   `ref.chain = 'bank:usd'`, `ref.tx_hash = bank_tx_id`, `log_index = 0`.

The existing `creditDeposit` idempotency key already prevents a second credit
for the same `(chain, txHash, logIndex)`.

### Payment path

Add `Store.creditPaymentDeposit(delta, intent)` with the same atomicity:

1. updates the payment intent to `succeeded` and attaches `operation_id`;
2. increments `reserves.reserve_raw` by `net_raw` (only when the instant float
   covers it or the settlement has arrived);
3. inserts the pending `deposit` operation with the provider reference.

If the instant float does not cover the payment, leave the intent `processing`
and create the operation only after `payment_settlements` shows the funds
available. Do not create a `deposit` row that the ledger cannot back.

---

## 11. Wallet UX

### 11.1 `/deposit`

Extend `expo-app/sources/lib/depositAssets.ts` from an EVM-only network list to a
discriminated union:

```ts
type DepositNetwork =
  | { kind: 'evm'; id; name; chain; tokenAddress; decimals; explorer; confirmations; direct? }
  | { kind: 'bank'; id: 'usd-bank'; assetId: 'usd'; name: 'Bank transfer (USD)'; min; max }
  | { kind: 'card'; id: 'usd-card'; assetId: 'usd'; name: 'Card / Google Pay'; min; max }
  | { kind: 'paypal'; id: 'usd-paypal'; assetId: 'usd'; name: 'PayPal'; min; max };
```

`app/deposit.tsx`:

- Coin → method step for USD: **Bank transfer**, **Card / Google Pay**,
  **PayPal**.
- Bank: fetch `/deposit-intents`, show bank details + server-issued reference,
  copy button, “I have sent it” (optional), poll `/deposits`.
- Card/Google Pay/PayPal: show amount + fee + net USD-X, “Instant” badge, KYC
  notice; `POST /payment-intents`; open `checkoutUrl` with
  `WebBrowser.openBrowserAsync` (native) or redirect (web); poll
  `/payment-intents/:id` on return/foreground.
- Never collect card data. Never treat the return URL as proof of payment.
- Show `pending → credited` with the provider receipt and fee.
- i18n all 12 locales (`deposit`, `extAsset`, notices).

### 11.2 Unified issuer URL

`/external-asset` currently uses the manual `distributor` settings. For USD-X,
use the same baked issuer URL/bearer as USDT (`services/ethBridge.ts`,
`lib/issuerApiUrl.ts`) so a fresh install works with no Settings edit. Keep the
distributor adapter for non-issuer rails only.

### 11.3 Balances and quotes

- Point the external balance/portfolio source at the issuer `/balances` (or
  merge it) so deposited USD-X is visible without manual setup.
- Expose active `account_holds` as `heldRaw` (or subtract them from
  available/withdrawable) and show “Held for review” in the wallet. A hold is a
  risk control; the ledger rows are not silently rewritten.
- `lib/issuerQuote.ts` / `trade.tsx`: require canonical token ids for `USD`,
  `GOLD` once they are issuer-backed. An unreachable issuer must omit
  the USD market, never fall back to a same-named token.
- `USD` in `externalAssets.ts` gets the issued `l1TokenId`; the order book
  already supports a non-`bc` quote (`getOrderPriceShift` returns 6).

---

## 12. KYC, fraud and chargebacks

This is a gating workstream, not a UI detail.

### 12.1 Identity

- KYC provider (Stripe Identity, Persona, Onfido, Sumsub, or the licensed
  on-ramp’s KYC).
- Sanctions/PEP screening on the account, card country, IP, email/phone.
- Store only the verification verdict + provider reference, not documents.
- Unverified accounts can use bank wire but not card/PayPal instant.

### 12.2 Fraud

- 3DS/SCA for card.
- Stripe Radar rules / PayPal fraud filters.
- Velocity limits per account, card fingerprint, IP and device.
- Block high-risk jurisdictions and mismatched country/currency.
- Manual review queue for large/first-time/high-risk payments.

### 12.3 Chargebacks

- Keep the chargeback reserve funded.
- On dispute: mark the intent, place an `account_holds` row, notify the user,
  and give the operator a case.
- If the USD-X was already traded: record a loss; do not edit settled balances
  silently.
- Pause instant deposits automatically if the dispute rate or float coverage
  breaches the policy threshold.

### 12.4 Refunds

- Refund through the provider, then freeze/burn the corresponding USD-X.
- If the user already traded, apply the collection/insurance policy.
- Refunds require an operator token, not the wallet bearer.

---

## 13. Compliance and provider approval

- **Provider approval is the first gate.** Stripe and PayPal restrict
  crypto/stablecoin sales in many jurisdictions; “buy USD-X with a card” may be
  treated as money transmission/e-money issuance. Confirm in writing before
  building the direct integration.
- **Fallback: licensed on-ramp.** If direct approval is not available, integrate
  a licensed on-ramp (MoonPay/Transak/Ramp/Stripe Crypto Onramp where eligible)
  behind the same `PaymentIntent`/webhook interface. The provider handles KYC,
  fraud, chargebacks and licensing, and delivers USDC/USDT to the issuer; the
  issuer verifies and mints USD-X 1:1. This is usually the faster compliant path
  and is closest to Binance’s model.
- **Money transmission/e-money**: legal sign-off, safeguarding of reserve funds,
  terms, refund policy, sanctions and transaction monitoring.
- **Card network rules**: prohibited/restricted business list, MCC, 3DS
  requirements, chargeback thresholds.
- **Data protection**: no card data in the wallet; provider tokens only; minimal
  PII; retention policy.

---

## 14. Testing

### Unit

- Stripe/PayPal adapters with mocked HTTP: intent creation, status mapping,
  amount conversion (cents ↔ 6 dp, decimal strings ↔ 6 dp), currency rejection.
- Webhook signature success/failure, duplicate event id, out-of-order event,
  unknown intent.
- Fee/net arithmetic and `net + fee = amount`.
- KYC/limit enforcement and instant-vs-delayed decision.
- Bank reference creation, match, unmatched, duplicate `bank_tx_id`.

### Postgres

`services/asset-issuer/test/pg-smoke.ts`:

- `payment_events (provider, provider_event_id)` uniqueness.
- `payment_intents` unique provider id and `net + fee = amount`.
- `creditPaymentDeposit` and `creditBankDeposit` atomicity (no reserve without
  an operation, no operation without a reserve credit).
- `bank_deposits (asset_id, bank_tx_id)` duplicate import is a no-op.
- `reserve_covers_supply` still holds after instant and delayed mints.

### Browser / end-to-end

Add `e2e/payments-mock.mjs` with a mock Stripe/PayPal server and a Playwright
spec:

- card checkout → webhook → instant credit → USD-X balance;
- duplicate webhook (one credit only);
- wrong amount/currency (rejected, no mint);
- PayPal capture verification;
- refund → hold/burn;
- dispute → account hold, market still readable;
- provider outage → intent `processing`, no failed deposit;
- bank wire → server reference → statement import → credit.

### Sandbox / live

- Stripe test mode + PayPal sandbox behind env-gated tests.
- Google Pay test environment via Stripe.
- Real canary: small amounts, one rail at a time, daily reconciliation.

---

## 15. Phases and estimate

| Phase | Deliverable | Estimate |
|---|---|---|
| P0 | Provider approval, KYC vendor, fee/limit policy, float/chargeback reserve, legal | 1–2 weeks, gated |
| P1 | USD-X issuance on `L1-order` (token id, signers, policy) | 3–5 days |
| P2 | Issuer payment core: intents, webhooks, adapters, float, ledger, mint | 2–3 weeks |
| P3 | Wallet method picker + hosted checkout + status polling + i18n | 1–2 weeks |
| P4 | Stripe card/Google Pay + PayPal sandbox | 1 week |
| P5 | Fraud/chargeback drills, float monitoring, live canary | 2 weeks |

Roughly **6–8 weeks** after USD-X issuance, plus provider/legal onboarding. Bank
wire can ship first; instant rails follow.

### Recommended v1

1. Ship **bank wire → USD-X** first.
2. Add **Stripe hosted checkout** for card + Google Pay and **PayPal hosted
   checkout**, using the same payment-intent/webhook core.
3. Instant mint only for KYC’d users under a small limit, backed by a prefunded
   USD float and chargeback reserve.
4. Large or risky payments stay **pending until PSP settlement**.
5. Keep the provider abstraction so a licensed on-ramp can be added without
   changing the wallet flow.

---

## 16. Risks and open decisions

| Risk | Mitigation |
|---|---|
| Stripe/PayPal prohibit crypto sales | Confirm before building; licensed on-ramp fallback |
| Chargebacks / card fraud | KYC, 3DS, Radar, instant limits, prefunded float, chargeback reserve, holds |
| Float shortfall | Monitor coverage, auto-pause instant, fall back to settlement-delayed mint |
| Webhook forgery/replay | Signature verification, unique provider event id, re-fetch provider state |
| Google Pay in WebView | Hosted checkout in system browser / Custom Tab |
| Refund after the user traded | Holding period, limits, reserve, collection policy |
| PCI / card data | Hosted checkout only; no card data in the wallet or issuer |
| Regulatory (e-money/money transmission) | Legal gate; licensed provider if needed |
| On-chain allowlist friction | Batch policy updates or use DENYLIST with off-chain KYC; decide in P0 |
| Fake USD token | Canonical `l1TokenId` for USD/GOLD; no name fallback |

Open decisions:

1. Direct Stripe/PayPal or a licensed on-ramp for v1? *(Recommend on-ramp if
   provider approval is uncertain.)*
2. Instant limits and KYC tiers per jurisdiction.
3. Who pays the provider fee (user or issuer) and how it is displayed.
4. Float size, chargeback reserve, and auto-pause thresholds.
5. KYC vendor and data-retention policy.
6. Refund-after-trade collection policy.
7. Stripe Checkout vs Payment Element (hosted first).
8. Bank wire only, or add ACH/RTP/FedNow later.
9. Whether the wallet’s `USD` market should list before USD-X issuance (it
   should not; omit the market until the canonical token resolves).

---

## 17. If this is merchant checkout instead

The bank/payment core is the same. A merchant flow adds:

- a payment intent bound to an **invoice** with a fixed amount and expiry;
- a reference/checkout page the customer can open without a wallet;
- a provider webhook → merchant callback/webhook, with retries and signatures;
- over/underpayment and partial-payment rules;
- refunds and disputes tied to the invoice;
- settlement reporting to the merchant.

Do not reuse a wallet deposit intent as a merchant invoice without an invoice
id and amount binding.

---

## 18. What not to do

- Don’t use the P2P engine’s L0 escrow as the USD on-ramp. It is a separate,
  L0-only settlement path and `fundEscrowAndLock` rejects non-L0 `giveChain`.
- Don’t reuse the Ethereum-USDT deposit rail for a USD wire. That is a different
  reserve and a different liability.
- Don’t accept a screenshot/receipt as a bank deposit or card payment. Only a
  settled bank statement line or a signature-verified provider event may credit.
- Don’t ship the current `buildDepositReference()` for bank rails. It cannot be
  resolved to an account by the issuer.
- Don’t expose `POST /mint-requests` to the app. It is an operator route and
  assumes the reserve already exists.
- Don’t publish a `redemptionAddress` for USD-X until the bank payout side is
  real.
- Don’t put Stripe/PayPal secret keys in the wallet bundle.
- Don’t mint the gross card amount when the fee is deducted; mint `net_raw`.

---

## 19. References

- Design: [`external-assets-order-trade.md`](./external-assets-order-trade.md)
- Operations: [`external-assets-operations.md`](./external-assets-operations.md)
- USDT issuer rail: [`usdt-issuer-deposit-withdraw.md`](./usdt-issuer-deposit-withdraw.md)
- Issuer key risk: [`issuer-key-risk-review.md`](./issuer-key-risk-review.md)
- Redeem intent: [`redeem-intent.md`](./redeem-intent.md)
- Existing PayPal client: `services/p2p-verify/src/paypal.ts`
- Issuer: `services/asset-issuer/src/{server,config,executor,store,schema.sql}`
- Wallet: `expo-app/sources/app/deposit.tsx`,
  `expo-app/sources/lib/depositAssets.ts`,
  `expo-app/sources/lib/externalAssets.ts`,
  `expo-app/sources/lib/issuerQuote.ts`,
  `expo-app/sources/services/ethBridge.ts`
- App scheme/hosted browser: `expo-app/app.config.js` (`bigtai`),
  `expo-web-browser`
