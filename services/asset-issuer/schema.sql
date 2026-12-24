-- asset-issuer schema (PostgreSQL).
--
-- Every operation carries a natural key for chain-observed work so a retry, a
-- reorg replay or a double webhook cannot mint twice:
--   unique (chain, tx_hash, log_index)
--
-- Balances and reserves are stored as NUMERIC(38,0) text-compatible integers
-- (smallest units). Never floats.

CREATE TABLE IF NOT EXISTS assets (
    asset_id          TEXT PRIMARY KEY,
    symbol            TEXT NOT NULL,
    external_decimals INTEGER NOT NULL CHECK (external_decimals BETWEEN 0 AND 36),
    l1_decimals       INTEGER NOT NULL DEFAULT 6 CHECK (l1_decimals = 6),
    max_supply_raw    NUMERIC(38, 0) NOT NULL,
    max_mint_raw      NUMERIC(38, 0) NOT NULL,
    enabled           BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS reserves (
    asset_id     TEXT PRIMARY KEY REFERENCES assets (asset_id),
    reserve_raw  NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (reserve_raw >= 0),
    supply_raw   NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (supply_raw >= 0),
    dust_raw     NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (dust_raw >= 0),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- the solvency line, enforced by the database as well as the service
    CONSTRAINT reserve_covers_supply CHECK (supply_raw <= reserve_raw)
);

CREATE TABLE IF NOT EXISTS operations (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('deposit', 'mint', 'withdrawal', 'redeem', 'transfer', 'wrap', 'unwrap', 'big_buy')),
    asset_id      TEXT NOT NULL REFERENCES assets (asset_id),
    account       TEXT NOT NULL,
    amount_raw    NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    l1_amount_raw NUMERIC(38, 0) NOT NULL CHECK (l1_amount_raw >= 0),
    status        TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'refunded')),
    chain         TEXT,
    tx_hash       TEXT,
    log_index     INTEGER,
    idempotency_key TEXT,
    external_ref  TEXT,
    -- verified EVM destination from a signed redemption intent
    destination   TEXT,
    -- external payout/mint tx hash, written before the ledger settles
    payout_ref    TEXT,
    -- token-creation reference for a mint (or 'attempted' while the signer runs)
    issuance_ref  TEXT,
    -- when the payout signer was started (outcome may be unknown; blocks requeue)
    payout_attempted_at TIMESTAMPTZ,
    attempts      INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT operation_ref_complete CHECK (
        (chain IS NULL AND tx_hash IS NULL AND log_index IS NULL)
        OR (chain IS NOT NULL AND tx_hash IS NOT NULL AND log_index IS NOT NULL)
    )
);

-- Existing databases: add the signed-intent destination column.
ALTER TABLE operations ADD COLUMN IF NOT EXISTS destination TEXT;
-- Existing databases: allow the bidirectional BIG bridge kinds.
ALTER TABLE operations DROP CONSTRAINT IF EXISTS operations_kind_check;
ALTER TABLE operations ADD CONSTRAINT operations_kind_check
    CHECK (kind IN ('deposit', 'mint', 'withdrawal', 'redeem', 'transfer', 'wrap', 'unwrap', 'big_buy'));
-- Existing databases: allow an out-of-range unwrap whose ERC-20 was returned
-- off-chain to be marked `refunded` instead of staying `pending` (or `failed`,
-- which is still claimable after a limit change and could pay a second leg).
ALTER TABLE operations DROP CONSTRAINT IF EXISTS operations_status_check;
ALTER TABLE operations ADD CONSTRAINT operations_status_check
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'refunded'));
-- Existing databases: add the payout/mint transaction hash.
ALTER TABLE operations ADD COLUMN IF NOT EXISTS payout_ref TEXT;
-- Existing databases: add the reissuance reference for mints.
ALTER TABLE operations ADD COLUMN IF NOT EXISTS issuance_ref TEXT;
-- Existing databases: when the payout signer was started (ambiguous outcome
-- guard; a requeue must not pay twice).
ALTER TABLE operations ADD COLUMN IF NOT EXISTS payout_attempted_at TIMESTAMPTZ;

-- A signer result is evidence even when its worker no longer owns the claim.
CREATE TABLE IF NOT EXISTS payout_receipts (
    operation_id TEXT NOT NULL REFERENCES operations(id),
    attempt INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    PRIMARY KEY(operation_id, attempt, tx_hash)
);

-- An empty or whitespace-only payout reference is not evidence (an older local
-- signer could report one). PostgreSQL's btrim() strips spaces only, and
-- `[[:alnum:]]` is locale-sensitive (`'é'` matches it under en_US.utf8), so use
-- the locale-independent `C` collation with explicit ASCII ranges — the same
-- rule as `hasRecordedPayout` in TypeScript. Unsettled ones are quarantined: the
-- signer may have broadcast without a usable hash, so they are neither paid nor unpaid.
UPDATE operations
   SET status = 'failed',
       error = COALESCE(error, 'legacy payout reference was unusable; reconcile on chain before requeue'),
       payout_attempted_at = COALESCE(payout_attempted_at, now())
 WHERE payout_ref IS NOT NULL
   AND payout_ref COLLATE "C" !~ '[A-Za-z0-9]'
   AND status <> 'completed';

UPDATE operations SET payout_ref = NULL
 WHERE payout_ref IS NOT NULL AND payout_ref COLLATE "C" !~ '[A-Za-z0-9]';

-- idempotency: one operation per observed chain event
CREATE UNIQUE INDEX IF NOT EXISTS operations_chain_ref
    ON operations (chain, lower(tx_hash), log_index)
    WHERE chain IS NOT NULL;

-- Redemption refs are stored as the verifier's canonical outpoint (lower-case,
-- no `0x`). Normalize pre-rename rows so the unique index sees one identity;
-- a collision means two rows already authorize the same return and must be
-- reconciled by hand (warn instead of failing the whole schema apply).
DO $$
BEGIN
    UPDATE operations
       SET tx_hash = lower(regexp_replace(tx_hash, '^0x', ''))
     WHERE kind = 'redeem'
       AND tx_hash IS NOT NULL
       AND tx_hash <> lower(regexp_replace(tx_hash, '^0x', ''));
EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'duplicate canonical redeem tx refs exist; reconcile operations before deploying';
END $$;

CREATE INDEX IF NOT EXISTS operations_account_created
    ON operations (account, created_at DESC);

-- idempotency for API-initiated requests (mobile retries), separate from chain refs
CREATE UNIQUE INDEX IF NOT EXISTS operations_client_key
    ON operations (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Signed redemption intents: the nonce/hash guard a replay, and the operation
-- carries the verified destination that the treasury may release to.
CREATE TABLE IF NOT EXISTS redeem_intents (
    asset_id     TEXT NOT NULL REFERENCES assets (asset_id),
    account      TEXT NOT NULL,
    nonce        TEXT NOT NULL,
    intent_hash  TEXT NOT NULL,
    destination  TEXT NOT NULL,
    amount_raw   NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    expiry       BIGINT NOT NULL,
    operation_id TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (asset_id, account, nonce),
    CONSTRAINT redeem_intent_hash_unique UNIQUE (intent_hash)
);

-- Mint capacity reservations: a worker reserves headroom (reserve + caps)
-- before calling the L1 signer, so two concurrent mints cannot both pass the
-- execution-time check. The settlement consumes the row.
CREATE TABLE IF NOT EXISTS mint_reservations (
    operation_id TEXT PRIMARY KEY,
    asset_id     TEXT NOT NULL REFERENCES assets (asset_id),
    amount_raw   NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mint_reservations_asset
    ON mint_reservations (asset_id);

CREATE TABLE IF NOT EXISTS holder_balances (
    asset_id      TEXT NOT NULL REFERENCES assets (asset_id),
    account       TEXT NOT NULL,
    available_raw NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (available_raw >= 0),
    pending_raw   NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (pending_raw >= 0),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (asset_id, account)
);

-- Per-user EVM deposit addresses (Binance-style). One row per L1 account:
-- the address is the attribution key, because an ERC-20 transfer carries no
-- memo. `address` is stored lower-case; the API returns EIP-55.
-- Re-run this file on an existing database to add the table.
CREATE TABLE IF NOT EXISTS deposit_addresses (
    asset_id      TEXT NOT NULL REFERENCES assets (asset_id),
    account       TEXT NOT NULL,
    address       TEXT NOT NULL,
    address_index BIGINT NOT NULL CHECK (address_index >= 0),
    chain         TEXT NOT NULL DEFAULT 'ethereum',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (asset_id, account),
    -- Global, not per asset: one address must never belong to two holders
    -- (the sweeper would reuse a nonce) or to two assets.
    CONSTRAINT deposit_address_address_unique UNIQUE (address),
    CONSTRAINT deposit_address_index_unique UNIQUE (address_index)
);

CREATE INDEX IF NOT EXISTS deposit_addresses_address
    ON deposit_addresses (lower(address));

-- Scanner cursor: the highest fully processed block per chain. The pass reads
-- it, scans forward to the finalized head, and only then advances it, so a
-- restart resumes instead of re-reading the same 2,000-block window forever.
CREATE TABLE IF NOT EXISTS scan_cursors (
    chain      TEXT PRIMARY KEY,
    block      BIGINT NOT NULL CHECK (block >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Progress inside a block window that did not finish within the scan budget.
-- The block cursor above must not advance over a partial window, so the next
-- batch position (stable address order) is checkpointed here separately.
CREATE TABLE IF NOT EXISTS scan_progress (
    chain       TEXT PRIMARY KEY,
    window_from BIGINT NOT NULL CHECK (window_from >= 0),
    window_to   BIGINT NOT NULL CHECK (window_to >= window_from),
    next_batch  INTEGER NOT NULL CHECK (next_batch >= 0),
    plan_fingerprint TEXT,
    plan_json   TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Existing databases: bind the checkpoint to the watch plan that produced it.
ALTER TABLE scan_progress ADD COLUMN IF NOT EXISTS plan_fingerprint TEXT;
-- Existing databases: keep the open window's fixed watch plan.
ALTER TABLE scan_progress ADD COLUMN IF NOT EXISTS plan_json TEXT;

-- ── USD on-ramp: bank references and instant-payment intents ────────────────
-- A bank reference is issued by the server and stored with the L1 account that
-- must be credited. The client-generated `buildDepositReference()` is not
-- reversible and must not be used for a real wire.
CREATE TABLE IF NOT EXISTS deposit_intents (
    reference  TEXT PRIMARY KEY,
    asset_id   TEXT NOT NULL REFERENCES assets (asset_id),
    account    TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('open', 'used', 'expired')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ
);

-- One open reference per (asset, account): a repeated request returns it.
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
    -- The bank transaction id is the idempotency key: re-importing a statement
    -- must never credit the reserve twice.
    UNIQUE (asset_id, bank_tx_id),
    CONSTRAINT bank_deposit_account_required CHECK (
        status IN ('unmatched', 'rejected') OR account IS NOT NULL
    )
);

CREATE INDEX IF NOT EXISTS bank_deposits_status_created
    ON bank_deposits (status, created_at);

CREATE TABLE IF NOT EXISTS payment_intents (
    id                TEXT PRIMARY KEY,
    account           TEXT NOT NULL,
    asset_id          TEXT NOT NULL REFERENCES assets (asset_id),
    provider          TEXT NOT NULL CHECK (provider IN ('stripe', 'paypal')),
    method            TEXT NOT NULL CHECK (method IN ('card', 'google_pay', 'apple_pay', 'stripe', 'paypal')),
    amount_raw        NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    fee_raw           NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (fee_raw >= 0),
    provider_fee_raw  NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (provider_fee_raw >= 0),
    charge_raw        NUMERIC(38, 0) CHECK (charge_raw IS NULL OR charge_raw >= amount_raw),
    net_raw           NUMERIC(38, 0) NOT NULL CHECK (net_raw > 0),
    currency          TEXT NOT NULL CHECK (currency = 'USD'),
    status            TEXT NOT NULL CHECK (status IN (
                          'created', 'requires_action', 'processing', 'succeeded',
                          'failed', 'refunded', 'disputed', 'expired')),
    provider_intent_id TEXT,
    provider_charge_id TEXT,
    checkout_url      TEXT,
    idempotency_key   TEXT,
    instant           BOOLEAN NOT NULL DEFAULT FALSE,
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    operation_id      TEXT REFERENCES operations (id),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at        TIMESTAMPTZ,
    error             TEXT,
    CONSTRAINT payment_intent_net CHECK (net_raw + fee_raw = amount_raw)
);

CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_provider_id
    ON payment_intents (provider, provider_intent_id)
    WHERE provider_intent_id IS NOT NULL;

-- A client retry with the same key returns the same intent. Scoped to the
-- account/asset so one user's key cannot collide with another's.
CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_client_key
    ON payment_intents (account, asset_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS payment_intents_account_created
    ON payment_intents (account, created_at DESC);

CREATE INDEX IF NOT EXISTS payment_intents_status_created
    ON payment_intents (status, created_at);

-- Existing databases: Stripe replaced PayPal as the instant USD rail (PayPal
-- remains allowed only so historical rows still decode).
ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_method_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_method_check
    CHECK (method IN ('card', 'google_pay', 'apple_pay', 'stripe', 'paypal'));

-- Existing databases: the payment-provider (Stripe) processing fee is added
-- on top of the credit amount and paid by the customer. Legacy rows have no
-- provider fee; `charge_raw` NULL means "charged amount_raw".
ALTER TABLE payment_intents
    ADD COLUMN IF NOT EXISTS provider_fee_raw NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (provider_fee_raw >= 0);
ALTER TABLE payment_intents
    ADD COLUMN IF NOT EXISTS charge_raw NUMERIC(38, 0) CHECK (charge_raw IS NULL OR charge_raw >= amount_raw);

-- Direct BIG sale: CNY paid through Stripe Checkout (WeChat Pay) for a fixed
-- amount of native BIG. Kept separate from payment_intents (USD-X on-ramp):
-- capture creates a pending `big_buy` operation and the worker pays BIG from the
-- issuer's L1 float; there is no reserve/supply ledger effect.
CREATE TABLE IF NOT EXISTS big_sales (
    id                 TEXT PRIMARY KEY,
    account            TEXT NOT NULL,
    provider           TEXT NOT NULL CHECK (provider = 'stripe'),
    method             TEXT NOT NULL CHECK (method = 'wechat_pay'),
    currency           TEXT NOT NULL CHECK (currency = 'CNY'),
    amount_raw         NUMERIC(38, 0) NOT NULL CHECK (amount_raw > 0),
    fee_raw            NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (fee_raw >= 0),
    charge_raw         NUMERIC(38, 0) CHECK (charge_raw IS NULL OR charge_raw >= amount_raw),
    big_amount_raw     NUMERIC(38, 0) NOT NULL CHECK (big_amount_raw > 0),
    price_raw_per_big  NUMERIC(38, 0) NOT NULL CHECK (price_raw_per_big > 0),
    status             TEXT NOT NULL CHECK (status IN (
                          'created', 'requires_action', 'processing', 'paid',
                          'failed', 'expired', 'refunded', 'disputed')),
    provider_intent_id TEXT,
    provider_charge_id TEXT,
    checkout_url       TEXT,
    idempotency_key    TEXT,
    operation_id       TEXT REFERENCES operations (id),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at         TIMESTAMPTZ,
    error              TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS big_sales_provider_id
    ON big_sales (provider, provider_intent_id)
    WHERE provider_intent_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS big_sales_client_key
    ON big_sales (account, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS big_sales_operation
    ON big_sales (operation_id)
    WHERE operation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS big_sales_account_created
    ON big_sales (account, created_at DESC);

CREATE INDEX IF NOT EXISTS big_sales_status_created
    ON big_sales (status, created_at);

-- Existing databases: the Stripe processing fee added on top of the CNY price
-- and paid by the buyer. Legacy rows have no fee (`charge_raw` NULL means
-- "charged amount_raw").
ALTER TABLE big_sales
    ADD COLUMN IF NOT EXISTS fee_raw NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (fee_raw >= 0);
ALTER TABLE big_sales
    ADD COLUMN IF NOT EXISTS charge_raw NUMERIC(38, 0) CHECK (charge_raw IS NULL OR charge_raw >= amount_raw);

CREATE TABLE IF NOT EXISTS payment_events (
    id                BIGSERIAL PRIMARY KEY,
    provider          TEXT NOT NULL CHECK (provider IN ('stripe', 'paypal')),
    provider_event_id TEXT NOT NULL,
    event_type        TEXT NOT NULL,
    payload           JSONB NOT NULL,
    signature_ok      BOOLEAN NOT NULL,
    received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at      TIMESTAMPTZ,
    error             TEXT,
    UNIQUE (provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS payment_events_unprocessed
    ON payment_events (received_at)
    WHERE processed_at IS NULL;

-- Operational float/chargeback tracking. The ledger reserve is the accounting
-- backing; this table is the liquid-coverage check for instant minting.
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

CREATE TABLE IF NOT EXISTS account_kyc (
    account           TEXT PRIMARY KEY,
    status            TEXT NOT NULL CHECK (status IN ('none', 'pending', 'verified', 'enhanced', 'rejected')),
    provider          TEXT,
    instant_limit_raw NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (instant_limit_raw >= 0),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS attestations (
    asset_id      TEXT NOT NULL REFERENCES assets (asset_id),
    version       BIGINT NOT NULL,
    reserve_raw   NUMERIC(38, 0) NOT NULL,
    supply_raw    NUMERIC(38, 0) NOT NULL,
    document_hash TEXT NOT NULL,
    published_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (asset_id, version)
);

-- `completed` is terminal: no UPDATE may leave it.
CREATE OR REPLACE FUNCTION operations_no_completed_rewrite() RETURNS trigger AS $$
BEGIN
    IF OLD.status = 'completed' AND NEW.status <> 'completed' THEN
        RAISE EXCEPTION 'operation % is completed and cannot be rewritten', OLD.id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS operations_completed_terminal ON operations;
CREATE TRIGGER operations_completed_terminal
    BEFORE UPDATE ON operations
    FOR EACH ROW EXECUTE FUNCTION operations_no_completed_rewrite();
