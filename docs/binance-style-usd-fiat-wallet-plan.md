# Binance-style USD fiat wallet — plan

**Status: proposal, 2026-12-12.** This is an alternative to issuing `USD-X`
yourself. It replicates the model Binance announced with **BPay Global**: a
licensed payment service provider (PSP) holds customer USD in a regulated fiat
e-wallet, connects SWIFT/card/Apple Pay/Google Pay, and lets the user convert
between USD and crypto inside the platform.

It does **not** replace an on-chain USD asset. The fiat e-wallet is off-chain;
`L1-order` still needs a token to trade. This plan explains where that token
comes from and how to integrate the fiat wallet safely.

Related:

- [`usd-fiat-l1-order-plan.md`](./usd-fiat-l1-order-plan.md) — issuing USD-X,
  bank/card/PayPal on-ramp, instant float and chargeback policy.
- [`external-assets-order-trade.md`](./external-assets-order-trade.md) — the
  L1-order asset/market design.
- [`usdt-issuer-deposit-withdraw.md`](./usdt-issuer-deposit-withdraw.md) — the
  existing issuer deposit/withdraw rail.
- [`external-assets-operations.md`](./external-assets-operations.md) — runbook.

---

## 1. What Binance actually did

Binance announced direct USD deposits and withdrawals in 70+ countries through
**BPay Global**, a payment service provider inside the Binance Group, licensed
by the Central Bank of Bahrain as a Payment Service Provider.

The important points:

- USD is held in a **regulated fiat e-wallet**, not in a Binance-issued stablecoin.
- Funding rails: **SWIFT** (zero deposit fee from Binance), **credit/debit card**,
  **Apple Pay**, **Google Pay**.
- Users can store USD, convert to crypto, trade, and withdraw.
- It is **not** BUSD. BUSD was issued by Paxos and has been wound down.
- It is **not** Binance Pay in fiat. Binance Pay is an internal crypto ledger
  payment; a merchant can price in fiat and settle in USDT, but the payer spends
  crypto.
- It is **not** a bank account and does not automatically carry bank deposit
  insurance.

Sources:

- Binance announcement:
  <https://www.binance.com/en/square/post/31391385759570>
- PR Newswire:
  <https://www.prnewswire.com/news-releases/binance-offers-direct-usd-deposits-and-withdrawals-worldwide-through-bpay-global-302590327.html>
- CoinLaw summary:
  <https://coinlaw.io/binance-direct-usd-deposits-global>
- Binance Pay QR:
  <https://www.binance.com/en/blog/payments/9086484227351916680>

**You cannot plug into BPay Global unless you are Binance.** The plan is to
replicate the model with a PSP/EMI licensed in your target jurisdictions.

---

## 2. Why use this model

| Benefit | Why it matters |
|---|---|
| Instant USD funding | SWIFT is not instant, but card/Apple Pay/Google Pay can be; SWIFT gives low-cost large transfers |
| Global USD access | One USD wallet can serve users in many countries |
| Licensed partner | KYC/AML, safeguarding, card acquiring and chargebacks sit with the PSP |
| No first-party stablecoin | You avoid becoming the issuer/reserve manager of USD-X |
| Lower regulatory lift | You integrate a licensed PSP instead of obtaining e-money/stablecoin licences yourself |
| Familiar UX | Bank transfer, card, Apple Pay, Google Pay in one flow |
| Faster launch | Partner integration is usually faster than a stablecoin issuance programme |

It is the right model if the goal is **“users can fund and withdraw USD easily”**
rather than **“we need our own on-chain USD token.”**

### 2.1 Rail or custodian?

Before integrating any Binance/BPay-style provider, decide **which role it
plays**. This is the difference between a payment pipe and a vault.

| Question | Rail | Custodian |
|---|---|---|
| Who holds the funds? | Provider briefly; then your bank/wallet | Provider for the user’s lifetime |
| Who is the user’s counterparty? | You / your on-chain wallet | The provider |
| Exposure duration | Seconds/minutes/days | Weeks/months/years |
| Provider freeze | One transfer is stuck; the rest is elsewhere | The user’s balance may be frozen |
| Provider insolvency | Limited to funds in transit | User funds are at risk |
| Who is the legal custodian? | You or the user (self-custody) | The provider |
| Reconciliation | Settlement/in-transit | Full customer-liability ledger |
| Disclosure | “Payment via Binance/BPay” | “Your USD is held by BPay/Binance Group” |
| Example | Binance withdrawal → your wallet; BPay deposit → your bank | User USD balance sitting in BPay; user USDT balance in Binance |

#### Rail model

```text
User -> Binance/BPay -> your bank / your on-chain wallet
```

1. User pays/deposits through the provider.
2. You detect the credit.
3. You immediately sweep it to your own custody:
   - bank account,
   - self-custody USDT/USDC,
   - your issuer reserve.
4. The user’s balance is in **your** ledger or on-chain, not at the provider.

Controls:

- automatic sweep and a small float limit;
- least-privilege API keys (no withdrawal if not needed);
- IP allowlist, M-of-M approval, key rotation;
- webhooks/status polling with idempotency;
- daily provider statement vs ledger reconciliation;
- fallback rail (bank, USDT, another PSP);
- wrong-chain/memo controls.

Remaining risks: settlement delay, chargebacks/reversals, API outage, wrong
network/address, and a freeze during the transfer window — but **not** long-term
custody/insolvency exposure beyond the float.

Legal/accounting: you are the custodian/issuer of the user’s balance; the
provider is a vendor. Funds in transit are a receivable/float, not customer
deposits at the provider. You still need your own safeguarding/licensing if you
hold user balances.

#### Custodian model

```text
User -> Binance/BPay account
          ^
          |
     your ledger says the user has a balance
```

The provider holds the user’s funds; you are an agent/interface:

1. User’s USD/USDT sits at Binance/BPay.
2. Your platform shows a balance, but the real asset is at the provider.
3. Withdrawals are executed by the provider under their terms.
4. A provider freeze, pause or failure can strand the user.

Controls:

- a legal agreement defining the user’s claim;
- segregation/safeguarding, in writing;
- disclosure: “funds are held by BPay/Binance Group, not by us”;
- proof of reserves/attestation;
- multi-provider diversification;
- exit/portability plan;
- incident plan for freeze/insolvency;
- daily reconciliation of user liabilities vs provider assets;
- a complaint/recourse process.

Risks: counterparty/insolvency, freeze/closure, terms changes, regulatory
action, operational outage, no on-chain proof, concentration, and legal
characterization as money transmission/agent.

Legal/accounting: customer funds are an asset at the provider and a liability to
users. Confirm whether they are segregated or on the provider’s balance sheet.
A PSP licence is better than an unregulated account, but it is **not** a bank
deposit guarantee.

#### The spectrum

| Model | User claim | Provider role | Your risk |
|---|---|---|---|
| Pure rail | On-chain/your bank | Transport only | Settlement/float |
| Custodial rail | Your ledger; funds at provider | Transport + short-term hold | Float + reconciliation |
| Full custodian | Provider account | Holds user funds | Counterparty/insolvency/freeze |
| Self-custody | User’s keys | None | Key/chain risk |

#### Where `../vmproject` sits today

The current integration is closer to **custodian/centralized admin** than a pure
rail:

- `BinanceService` stores Binance addresses per user.
- `UserBinanceAction` pays from Binance with an **admin API key** and polls
  withdrawal status.
- `DepositAction` queries Binance deposits with an **admin API key**.
- `DepositBatchAction` pays USDT/ETH to a fixed `BinanceETHPayADDRESS`.
- `binance-java-api` is the vendored client.
- User balances are internal (`UserPay`/`Deposit`), not per-user on-chain
  custody.

That means:

- the Binance account and admin keys are a central point of failure;
- withdrawals depend on Binance;
- a Binance freeze/closure can halt user flows;
- there is no per-user on-chain proof;
- reconciliation is manual/async.

It is not BPay, but it has the same **Binance-controlled counterparty** pattern.

#### Where BPay Global sits

BPay Global is a **licensed PSP e-wallet inside the Binance Group**:

- If you open user e-wallets and leave balances there → **custodian model**.
- If you use it only to receive USD and sweep to your bank/on-chain → **rail
  model**.

BPay’s licence may impose safeguarding/segregation that an exchange account
lacks, but it is **still a Binance Group entity**, not independent custody, and
not a bank deposit guarantee.

#### Decision checklist

1. **Who does the user sue if funds are stuck?** You, BPay, or Binance?
2. **How long do funds sit at the provider?** Minutes or months?
3. **Who can freeze/withdraw?** The provider, you, or the user?
4. **Is the balance segregated/safeguarded?** In writing?
5. **Can you prove the balance on-chain?** No → custody.
6. **What happens if the provider fails?** Is the user a creditor?
7. **Who is the regulated entity?** You or the provider?
8. **Can you sweep automatically?** If not, you are a custodian by default.

#### Recommendation

**Use Binance/BPay as a rail, not as the custodian — unless you deliberately
want to be an agent for a Binance Group e-wallet.**

```text
User -> Binance/BPay (rail)
  -> sweep to your bank or self-custody USDT/USDC
  -> user holds USD-X / USDT on L1-order
```

- Keep only an operational float at Binance/BPay.
- Sweep daily/automatically.
- Use least-privilege API keys and M-of-M approvals.
- Disclose the provider risk.
- Do not use BPay USD as the 1:1 reserve for USD-X.
- Do not call the BPay balance “USD-X” or “your USD.”

If you choose the custodian model, disclose “funds are held by BPay/Binance
Group,” confirm safeguarding/insolvency treatment, diversify providers, and keep
an exit plan and proof of reserves.

**A rail is a pipe; a custodian is a vault. The pipe can freeze or leak, but the
vault can fail with your users’ money inside. Decide which one you are selling —
and disclose it.**

### 2.2 Why would a Binance user use L1-order?

**For a typical Binance user, there is no reason — unless `L1-order` gives them
something Binance does not.** If it is just another spot order book with USDT
pairs, Binance wins on liquidity, UX, brand, support and fiat rails.

`L1-order` has to be complementary, not a worse Binance.

#### What Binance is better at

- deep liquidity and tight spreads
- one-tap onboarding, mobile UX, support
- fiat rails, cards, SWIFT, BPay USD
- derivatives, Earn, loans, launchpool
- brand trust and security track record
- market-maker relationships
- regulatory coverage in many countries

No new chain beats that on day one.

#### Where L1-order can be better

| User need | Binance gap | `L1-order` value |
|---|---|---|
| **Self-custody** | Binance holds the keys; accounts can be frozen | User holds keys; settlement is on-chain |
| **Assets Binance will not list** | Listing committee, regulatory limits | Tokenized HKD/USD/GOLD/ETH, local RWAs, prediction markets, community assets |
| **Local P2P fiat** | P2P is still inside Binance’s account system | Direct buyer–seller settlement, local rails, on-chain escrow |
| **No exchange counterparty** | Exchange insolvency/freeze risk | No exchange IOU; user controls the asset |
| **On-chain payments** | Binance Pay is internal | Merchant/peer settlement on a public chain |
| **Auditability** | Internal ledger | Public order book, escrow, settlement |
| **Regional access** | Binance may not serve the country | Local issuer/operator can serve it |
| **Programmability** | Closed API | Token logic, prediction markets, escrow, composability |
| **Tokenized RWAs** | Limited listings | Issue/trade gold, HKD, USD, ETH representations |
| **Community/issuer control** | Binance decides | Issuer/community lists and governs assets |

#### Concrete reasons a Binance user would use L1-order

1. **“I want to hold the asset, not a Binance IOU.”**
   - Withdraw USDT from Binance to `L1-order`; trade there; the balance is
     on-chain, not an exchange liability.
2. **“Binance does not list this asset.”**
   - Tokenized HKD, gold, ETH, local stocks, prediction markets, community
     tokens. Listing can be faster than Binance’s committee.
3. **“I want local fiat without Binance custody.”**
   - P2P with WeChat/Alipay/bank/PayPal and on-chain escrow; useful where
     Binance P2P is restricted or users do not want exchange KYC.
4. **“I am in a country Binance does not serve.”**
   - A local issuer/operator can run `L1-order` under local rules.
5. **“I want on-chain payments/settlement.”**
   - Merchant payments, remittances, tokenized deposits, B2B settlement.
6. **“I want yield on tokenized assets.”**
   - A separate yield/fund product on `L1-order`; Binance Earn is inside
     Binance only.
7. **“I want predictable fees / no exchange freeze.”**
   - On-chain fees; no exchange risk review. (Regulatory/issuer freezes still
     exist.)

#### The hard truth

Most users do not care about self-custody or decentralization until something
goes wrong. They care about:

- can I buy the asset,
- is the price good,
- can I withdraw,
- is it fast,
- is it safe,
- does it have liquidity.

If `L1-order` cannot answer those better than Binance for a specific asset/use
case, users will stay on Binance.

#### The right strategy: complement Binance

Do not try to replace Binance spot. Use Binance as a **rail and liquidity
source**:

```text
Binance USDT
  -> withdraw to L1-order
  -> trade unique assets / P2P / payments
  -> withdraw back to Binance if needed
```

`L1-order` should be:

- the **self-custody settlement layer**,
- the **issuer/listing venue for assets Binance will not list**,
- the **local P2P/payment rail**,
- the **on-chain order book** for tokenized RWAs.

Binance remains the **on-ramp, liquidity hub and brand**.

#### What to build to give a Binance user a reason

1. A **unique asset** they cannot get on Binance (HKD-X, GOLD, ETH-X,
   prediction markets, local stocks).
2. A **self-custody wallet** with a clear “withdraw and hold” story.
3. **P2P rails** Binance does not support in that country.
4. **On-chain payments/settlement** for merchants.
5. A **one-step bridge**: deposit USDT from Binance, withdraw back.
6. **Liquidity**: a market maker for the unique pairs.
7. **Trust**: audits, reserve transparency, incident history.

#### Positioning statement

> Binance for liquidity and on-ramp; `L1-order` for self-custody, unique assets,
> local P2P and on-chain settlement.

If you cannot name the unique asset or use case, do not compete with Binance on
generic spot trading.

---

## 3. What it does not solve

The PSP e-wallet is **off-chain**. `L1-order` trades tokens, so you still need an
on-chain representation:

```text
User USD
  -> PSP e-wallet (off-chain)
  -> conversion / settlement
  -> USDC/USDT or USD-X on L1-order
  -> order book
```

So the model needs one of these:

1. **List a third-party stablecoin** (USDC/USDT) and use the PSP or a market
   maker to deliver it on-chain.
2. **Issue USD-X** and use the PSP as the funding rail (the existing USD-X plan).
3. **Keep the USD off-chain** and only convert when the user trades; the order
   book still needs an on-chain token for settlement.

The cleanest split is:

- **PSP e-wallet** = fiat cash account, deposits, withdrawals, KYC, cards.
- **Issuer/stablecoin rail** = on-chain USD representation.
- **`L1-order`** = trading and settlement.

Do not blur these three.

---

## 4. Target architecture

```text
Wallet
  │  USD deposit / withdraw
  ▼
Our fiat-wallet service
  │  PSP API + webhooks
  ▼
Licensed PSP / EMI
  │  SWIFT, card, Apple Pay, Google Pay
  │  segregated customer USD
  ▼
Fiat ledger (off-chain)
  │  balances, transactions, fees, reconciliation
  │
  ├── withdraw USD back to bank/card
  │
  └── convert USD -> USDC/USDT or USD-X
          │
          ▼
      L1-order token
          │
          ▼
      order book / P2P / payments
```

The fiat ledger and the token ledger must be separate. A USD balance is not a
token balance; a conversion is an explicit operation with a quote, fee and
settlement reference.

---

## 5. Three implementation options

### Option A — PSP + third-party stablecoin (recommended for speed)

- User deposits USD into the PSP e-wallet.
- User converts USD to **USDC/USDT** through the PSP, a market maker, or the
  existing issuer rail.
- The token is credited on `L1-order`.
- No USD-X issuance, no first-party reserve.

Pros: fastest, least regulatory burden, deep stablecoin liquidity.
Cons: third-party stablecoin risk (freeze, depeg, issuer), PSP conversion fees,
less control over the quote asset.

### Option B — PSP + USD-X

- User deposits USD into the PSP e-wallet.
- The PSP settles USD to the issuer’s segregated reserve.
- The issuer mints **USD-X** 1:1 on `L1-order`.
- Withdrawals burn USD-X and pay out through the PSP.

Pros: first-party quote asset, control, on-chain composability.
Cons: you are the issuer; reserve, licensing, attestation, redemption and
stablecoin rules apply. The PSP is only the funding rail.

This is the existing [`usd-fiat-l1-order-plan.md`](./usd-fiat-l1-order-plan.md)
with the bank/card rails replaced or supplemented by the PSP.

### Option C — PSP only, no on-chain USD

- USD stays in the PSP e-wallet.
- Trades are executed against crypto; the platform converts at trade time.
- No USD token on `L1-order`.

Pros: simplest fiat UX.
Cons: not composable with `L1-order`; settlement is platform-intermediated; the
user cannot self-custody the USD representation.

**Recommendation:** start with **Option A** if the goal is a fast USD on-ramp;
use **Option B** only if USD-X is a strategic product.

---

## 6. Partner selection

You need a PSP/EMI that supports:

- the **countries** you serve (licensing passport/partners)
- **USD** accounts and **SWIFT** deposits/withdrawals
- **card acquiring** and **Apple Pay/Google Pay**
- **KYC/AML**, sanctions screening and transaction monitoring
- **segregated/safeguarded** customer funds
- **API + webhooks** for accounts, deposits, withdrawals, fees, status
- **idempotency** and reconciliation reports
- **crypto conversion/off-ramp** if you choose Option A
- acceptable **crypto policy** (many PSPs refuse crypto)
- **exit/portability** of customer balances and records
- clear **fee schedule**, chargeback/dispute rules and settlement timing

Do not select on price alone. The licence, safeguarding and exit terms matter
more than 20 bps.

---

## 7. Technical workstreams

### 7.1 Fiat-wallet service

New service (or a module in `services/asset-issuer`):

- `POST /fiat/accounts` — create/lookup the user’s PSP account.
- `GET /fiat/accounts/:id` — status, KYC, currencies, limits.
- `POST /fiat/deposit-intents` — SWIFT details, card/Apple Pay/Google Pay session.
- `GET /fiat/deposits/:id` — status.
- `POST /fiat/withdrawals` — bank/card withdrawal.
- `GET /fiat/balances` — available/pending, fees.
- `POST /fiat/convert` — quote and execute USD -> USDC/USDT (Option A) or
  USD -> USD-X (Option B).
- `POST /webhooks/psp` — signed PSP events, idempotent.

### 7.2 PSP adapter

```ts
export interface FiatWalletProvider {
  readonly id: 'psp';
  createAccount(input: CreateAccount): Promise<FiatAccount>;
  getAccount(externalId: string): Promise<FiatAccount>;
  createDepositIntent(input: DepositIntent): Promise<DepositIntentResult>;
  getDeposit(externalId: string): Promise<FiatTransaction>;
  createWithdrawal(input: Withdrawal): Promise<FiatTransaction>;
  getWithdrawal(externalId: string): Promise<FiatTransaction>;
  getBalances(externalId: string): Promise<FiatBalance[]>;
  verifyWebhook(rawBody: Uint8Array, headers: Record<string, string | undefined>): Promise<PspEvent | null>;
}
```

The adapter must:

- keep PSP secrets on the server, never in the wallet;
- verify webhook signatures over the raw body;
- store the event before processing;
- re-fetch the PSP transaction before crediting;
- be idempotent on `(provider, externalId, eventId)`;
- reconcile against the PSP statement daily.

### 7.3 Fiat ledger

```text
fiat_accounts
fiat_transactions
fiat_balances
conversion_quotes
conversion_orders
psp_events
psp_reconciliations
```

Core invariants:

- customer USD is not commingled with operating cash;
- `fiat_balance` equals the PSP balance plus/minus in-flight items;
- a conversion is atomic: debit USD, credit token, or fail both;
- a withdrawal reserves the USD before sending;
- a PSP reversal/chargeback can hold the balance;
- no token is minted without a settled or float-backed USD leg.

### 7.4 Conversion / on-chain settlement

Option A:

```text
USD in PSP
  -> market maker / PSP conversion
  -> USDC/USDT delivered to the issuer or L1 custody
  -> issuer credits the L1 token to the user
```

Option B:

```text
USD in PSP
  -> PSP settles to the issuer's segregated reserve
  -> issuer mints USD-X
  -> user holds/trades USD-X
```

Option B must reuse the existing USD-X reserve/mint controls; the PSP is just a
funding source. Do not mint before the PSP settlement or the pre-funded float
covers it.

### 7.5 Wallet UX

Add to the existing `/usd-deposit` screen (or a sibling `/usd-wallet`):

- **USD balance** from the PSP, distinct from token balances.
- **Deposit**: SWIFT details, card, Apple Pay, Google Pay.
- **Withdraw**: bank/card, fee and arrival estimate.
- **Convert**: USD -> USDC/USDT or USD-X, with quote, fee and net amount.
- **History**: deposits, withdrawals, conversions, statuses.
- Clear labels: “USD cash (PSP)” vs “USD-X (L1-order)” vs “USDC (L1-order)”.

Do not call the PSP balance “on-chain” or “self-custody”.

---

## 8. Data model (sketch)

```sql
CREATE TABLE fiat_accounts (
    id              TEXT PRIMARY KEY,
    account         TEXT NOT NULL,             -- wallet L1 account
    provider        TEXT NOT NULL,             -- psp id
    external_id     TEXT NOT NULL,             -- PSP customer/account id
    currency        TEXT NOT NULL CHECK (currency = 'USD'),
    status          TEXT NOT NULL CHECK (status IN ('pending','active','restricted','closed')),
    kyc_status      TEXT NOT NULL CHECK (kyc_status IN ('none','pending','verified','rejected')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, external_id),
    UNIQUE (account, provider, currency)
);

CREATE TABLE fiat_transactions (
    id              TEXT PRIMARY KEY,
    account_id      TEXT NOT NULL REFERENCES fiat_accounts (id),
    provider        TEXT NOT NULL,
    external_id     TEXT NOT NULL,
    type            TEXT NOT NULL CHECK (type IN ('deposit','withdrawal','conversion','fee','reversal')),
    amount_raw      NUMERIC(38,0) NOT NULL CHECK (amount_raw > 0),
    fee_raw         NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK (fee_raw >= 0),
    currency        TEXT NOT NULL CHECK (currency = 'USD'),
    status          TEXT NOT NULL CHECK (status IN ('pending','processing','completed','failed','reversed')),
    method          TEXT,                       -- swift/card/apple_pay/google_pay
    reference       TEXT,
    token_asset_id  TEXT,                       -- conversion target
    token_amount_raw NUMERIC(38,0),
    operation_id    TEXT,                       -- token ledger operation
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, external_id)
);

CREATE TABLE fiat_balances (
    account_id      TEXT NOT NULL REFERENCES fiat_accounts (id),
    currency        TEXT NOT NULL CHECK (currency = 'USD'),
    available_raw   NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK (available_raw >= 0),
    pending_raw     NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK (pending_raw >= 0),
    held_raw        NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK (held_raw >= 0),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, currency)
);

CREATE TABLE psp_events (
    id                BIGSERIAL PRIMARY KEY,
    provider          TEXT NOT NULL,
    provider_event_id TEXT NOT NULL,
    event_type        TEXT NOT NULL,
    payload           JSONB NOT NULL,
    signature_ok      BOOLEAN NOT NULL,
    received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at      TIMESTAMPTZ,
    error             TEXT,
    UNIQUE (provider, provider_event_id)
);
```

Add conversion quote/order tables when implementing Option A/B. Keep the fiat
ledger separate from `operations`; link them through `operation_id`.

---

## 9. Security and compliance

- **Licence:** the PSP must be licensed in the jurisdictions it serves; confirm
  passporting and crypto policy.
- **Safeguarding:** customer USD segregated, not lent/rehypothecated; clear
  beneficial ownership.
- **KYC/AML:** onboarding, sanctions/PEP screening, transaction monitoring,
  suspicious-activity reporting.
- **Card/chargeback:** the PSP handles acquiring, 3DS, fraud and disputes; agree
  who bears chargeback losses.
- **No FDIC/bank claim:** never imply the e-wallet is a bank deposit.
- **Data protection:** PSP/customer data, retention, cross-border transfer.
- **Outsourcing:** exit plan, data portability, service levels, audit rights.
- **Reconciliation:** daily PSP balance vs fiat ledger; alert on drift.
- **Incident plan:** PSP outage, frozen account, delayed settlement, reversal.

---

## 10. Testing

- Unit: PSP adapter with mocked HTTP; webhook signature; idempotency; amount/fee
  conversion; status mapping.
- Database: unique `(provider, external_id)`, `(provider, provider_event_id)`;
  balance holds; atomic conversion.
- E2E: deposit -> balance -> convert -> token -> withdraw; duplicate webhook;
  PSP outage; reversal/chargeback; KYC rejection.
- Sandbox: PSP test environment for SWIFT/card/Apple Pay/Google Pay.
- Reconciliation: run a statement import against the PSP report.

---

## 11. Phases and estimate

| Phase | Deliverable | Estimate |
|---|---|---|
| P0 | PSP/EMI selection, licence review, crypto policy, fees, safeguarding, legal | 2–4 weeks |
| P1 | PSP account/KYC/deposit/withdraw integration | 3–5 weeks |
| P2 | Fiat ledger, webhooks, reconciliation | 2–3 weeks |
| P3 | Conversion to USDC/USDT or USD-X | 2–3 weeks |
| P4 | Wallet UX, i18n, notifications | 2 weeks |
| P5 | Sandbox, reconciliation drills, canary | 2 weeks |

Roughly **8–12 weeks** after partner selection, dominated by PSP onboarding and
legal. Option A (third-party stablecoin) is faster than Option B (USD-X).

---

## 12. Risks and open decisions

| Risk | Mitigation |
|---|---|
| PSP refuses crypto | Choose a crypto-friendly PSP/EMI or use a licensed on-ramp |
| PSP insolvency/freeze | Segregation, disclosure, multiple providers, exit plan |
| Settlement delay | Pre-funded float or delayed conversion; do not mint unbacked |
| Chargebacks | PSP rules, limits, reserve, account holds |
| FX/currency mismatch | USD-only wallet; no multi-currency mixing |
| Regulatory classification | Legal review per country; no bank/FDIC claims |
| Customer confusion | Separate “USD cash (PSP)” and “USD-X/USDC (L1-order)” balances |
| API reliability | Timeouts, retries, idempotency, webhook replay, reconciliation |
| Customer data | Minimisation, retention, processor agreements |
| Rail/custodian ambiguity | Write the role into the contract and disclosure; see §2.1 |
| Binance Group concentration | Multiple providers, float limits, sweep, exit plan |

Open decisions:

1. **Rail or custodian?** Decide before integration; §2.1 is the checklist.
2. **Which unique wedge?** The asset/use case a Binance user cannot get there
   (§2.2). Without one, do not compete on generic spot trading.
3. **Option A or B?** Third-party stablecoin vs USD-X.
4. Which PSP/EMI and which jurisdictions?
5. Who bears chargeback/reversal losses?
6. Is the USD balance interest-bearing? *(Usually no; see the yield discussion.)*
7. Can the PSP convert to crypto, or do we need a market maker?
8. What are the deposit/withdrawal limits and fee schedule?
9. How do we disclose PSP counterparty risk?
10. Do we keep the existing bank wire/P2P rails alongside the PSP?

---

## 13. What not to do

- Do not call the PSP balance a bank deposit or a stablecoin.
- Do not mint USD-X before the PSP settlement or a pre-funded float covers it.
- Do not commingle customer USD with operating cash.
- Do not put PSP secrets in the wallet.
- Do not credit on a browser redirect; the signed webhook/re-fetch is the source
  of truth.
- Do not use one PSP as the only rail; keep bank/P2P/card alternatives.
- Do not promise instant withdrawal if the PSP settles later.
- Do not blur “rail” and “custodian”: if the provider holds the user balance,
  say so; if you hold it, say that too.
- Do not let a Binance/BPay API key be the only withdrawal authority.

---

## 14. Recommendation

1. **Decide the role:** rail or custodian (§2.1). Prefer **rail**: sweep to your
   bank/on-chain custody and keep only a float at Binance/BPay.
2. **Pick a licensed PSP/EMI** with USD SWIFT + card + Apple Pay/Google Pay and a
   crypto-friendly policy.
3. **Implement the fiat e-wallet** and its ledger first.
4. **Start with Option A** (convert to USDC/USDT) to get to market without a
   USD-X issuance programme.
5. **Add Option B (USD-X)** only if a first-party on-chain USD quote is a
   strategic requirement.
6. Keep the existing bank/P2P rails; the PSP is another rail, not a replacement.
7. Never attach yield to the USD balance or USD-X; use a separate yield product.
8. **Position as a complement to Binance:** name the unique asset/use case
   (§2.2) before competing on generic spot trading. Use Binance as the on-ramp
   and liquidity hub; `L1-order` is the self-custody/unique-asset/P2P layer.

This gives the Binance-style UX — USD in, USD out, card/Apple Pay/Google Pay,
SWIFT — without becoming a stablecoin issuer on day one.
