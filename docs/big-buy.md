# Direct BIG purchase (CNY via WeChat Pay on Stripe Checkout)

The wallet has a **Buy BIG** page (`/buy-big`, sidebar **Trade**) that buys
native BIG directly:

1. The buyer enters a CNY amount (default price **0.01 CNY per BIG**, operator
   configurable). The delivery address is the wallet's EC key base58 L1
   account; the issuer proves the L1 payout from that account's output history.
2. The issuer creates a Stripe Checkout Session in **CNY** restricted to
   **WeChat Pay**, with a fixed line-item quote of the BIG amount.
3. Stripe hosts the payment (desktop shows the WeChat QR, mobile opens the
   WeChat flow). No wallet key signs the payment and no secret reaches the app.
4. Stripe calls `POST <issuer>/webhooks/stripe`. The issuer verifies the
   signature, re-reads the session, verifies the captured amount/currency/account
   and atomically creates a pending `big_buy` operation linked to the order.
5. The settlement worker (`node dist/cli.js loop`) re-checks that the sale row
   is paid, calls the configured L1 signer with `operationId` (the HSM/MPC
   idempotency key), records the payout hash **before** retrying, verifies a
   confirmed native BIG output to the buyer's account, and completes the
   operation. The wallet polls the order and shows `paid` until the L1 payout
   confirms, then `completed` with the transaction hash.

The purchase is a sale from the issuer's L1 BIG float. It has **no**
reserve/supply ledger effect, unlike the USD-X deposit on-ramp. Keep the issuer
L1 wallet funded with BIG; an underfunded signer fails the operation and the
order stays `paid` until an operator reconciles/requeues it.

## Configuration

Set these on the issuer stack (see `deploy/env.issuer.example` and
`deploy/compose.asset-issuer.yml`; the file is gitignored per region):

```dotenv
PAYMENTS_LIVE=1
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
BIG_SALE_ENABLED=1
BIG_SALE_PRICE_CNY=0.01
BIG_SALE_MIN_CNY=1
BIG_SALE_MAX_CNY=10000
BIG_SALE_FEE_BPS=500
BIG_SALE_FEE_FIXED_CNY=2
BIG_SALE_ASSET_ID=big-sale
ALLOW_LIVE_L1=1
L1_URL=https://ordereu1.bigtangle.org
L1_SIGNER=command
L1_MINT_COMMAND=/usr/local/bin/l1-mint
```

Notes:

- The Stripe processing fee is added on top of the CNY price and paid by the
  buyer: `charge = ceil((price + fixed) * 10000 / (10000 - BIG_SALE_FEE_BPS))`
  (defaults 5% + CNY 2.00, covering WeChat Pay's 3% + EUR 0.25 and the 2%
  CNY->EUR conversion). The quoted BIG amount is unchanged; Checkout charges the
  total and the webhook verifies the gross capture against `charge_raw`. Set
  `BIG_SALE_FEE_BPS=0` and `BIG_SALE_FEE_FIXED_CNY=0` to absorb the fee. The
  wallet shows the fee and total charged before checkout.
- WeChat Pay on a German Stripe account supports **CNY** (not USD), which is
  why the direct sale is priced and charged in CNY. Stripe account settings must
  have WeChat Pay active; Checkout requests explicitly set
  `payment_method_types[0]=wechat_pay` and `payment_method_options[wechat_pay][client]=web`
  (required by Stripe's Checkout guide). On desktop Stripe renders a WeChat QR
  code; WeChat Pay in a mobile web browser (H5) is a Stripe private preview, so
  if most buyers open Checkout on a phone, ask Stripe to enable H5/mobile-web
  WeChat Pay for the account. Stripe also requires a live business website with
  the product, price and a working checkout page; `/buy-big` on the wallet site
  is that page.
- The sale is ready only when `BIG_SALE_ENABLED=1`, Stripe is configured
  (`PAYMENTS_LIVE=1` plus both keys), `ALLOW_LIVE_L1=1` resolves a signer
  (`L1_SIGNER=command` + `L1_MINT_COMMAND`, or a local `L1_ISSUER_KEY`), and
  `L1_URL` is set. `/big-buy/config` publishes `ready: false` with a reason
  otherwise (`disabled`, `Stripe is not configured`, `L1 payout signing is not
  configured`, `L1 output verification is not configured`); the wallet shows
  that reason and disables the action.
- Run the issuer with `NETWORK=Mainnet` on the production chain. The wallet
  sends a mainnet base58 (EC) account and the issuer validates it with its own
  network parameters, so a `NETWORK=Test` issuer rejects every real buyer with
  `account must be a valid Test base58 (EC) L1 beneficiary address`. Since
  `AUTH_MODE=off` is refused outside `NETWORK=Test`, Mainnet needs
  `AUTH_MODE=bearer` + `API_TOKEN` (or `hmac`) and the matching
  `EXPO_PUBLIC_ISSUER_API_TOKEN` in the web build.
- The signer's L1 account is the BIG float that pays buyers; keep it funded.
- `BIG_SALE_ASSET_ID` is an internal `assets` row used only by operations (FK)
  and the L1 signer (`l1TokenId: bc`). It is not listed in `/assets`; do not
  collide it with a public asset row.
- The command signer receives the existing `l1-mint-pay` operation with
  `assetId: big-sale`, `account` (EC base58), `amountRaw` (BIG 6-decimal raw)
  and `operationId`. It must dedupe on `operationId` like any other L1 payout.
- HMAC auth mode: the wallet's `/big-buy/*` calls are account-bound GETs/POSTs;
  the operator settlement route uses `x-bank-token` (`BANK_API_TOKEN` or
  `MINT_API_TOKEN`).

## Stripe webhook

Point the Stripe webhook destination at the issuer path, for example:

`https://eu.wallet.bigt.ai/issuer/webhooks/stripe`

Subscribe at least to `checkout.session.completed`, `checkout.session.expired`,
`charge.refunded`, and `charge.dispute.created` / `charge.dispute.closed`. The
same endpoint handles the USD-X on-ramp (`payment_intents`) and direct BIG sales
(`big_sales`); the event's intent id selects the table after signature
verification.

If a webhook is missed, the buyer can tap **Refresh status**; an operator can
settle a captured session with:

```bash
curl -X POST -H "x-bank-token: $BANK_API_TOKEN" \
  https://eu.wallet.bigt.ai/issuer/big-buy/orders/<orderId>/settle
```

Refunds/disputes update the sale's risk status. A `big_buy` operation that has
not paid BIG yet fails closed instead of paying; one already paid is never sent
again.

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/big-buy/config` | Price, limits, provider/method, `ready` and reason |
| `POST` | `/big-buy/orders` | `{ account, amount, idempotencyKey? }` -> Checkout URL + quote |
| `GET` | `/big-buy/orders/:id?account=` | Buyer-scoped order status (`paid` -> `completed` + payout hash) |
| `GET` | `/big-buy/orders?account=&limit=` | Buyer's recent purchases |
| `POST` | `/big-buy/orders/:id/settle` | Operator recovery (`x-bank-token`) for a captured payment |

`account` must be a checksum-valid **base58 (EC)** L1 beneficiary address; a PQ
address envelope is refused because the payout proof is address-indexed history.

## Tests

- `services/asset-issuer/test/bigSale.test.ts` — config/quote validation,
  Checkout request (CNY + WeChat Pay), routes, webhook capture/idempotency,
  refund fail-closed, operator settle, automatic L1 payout and confirmation.
- `services/asset-issuer/test/payments.stripe.test.ts` — exact Stripe form
  fields for the CNY/WeChat session.
- `expo-app/sources/lib/__tests__/bigBuy.test.ts`,
  `services/__tests__/bigBuy.test.ts`, `services/__tests__/bigBuyPending.test.ts`
  — client validation, quote parsing, order polling persistence.
