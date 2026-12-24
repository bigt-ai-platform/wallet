/**
 * Postgres `Store` implementation (see `schema.sql`).
 *
 * Not covered by the unit tests: this repository has no database in CI, so the
 * domain and HTTP layers are tested against `MemoryStore` and this file is
 * verified by running it against a real Postgres before deployment. The queries
 * are deliberately simple (no CTEs, no window functions) so they can be reviewed
 * line by line.
 *
 * Amounts are NUMERIC(38,0) and come back from `pg` as strings; they are
 * converted to BigInt at this boundary so the rest of the service never sees a
 * float.
 */

import { Pool } from 'pg';
import type { AssetConfig } from './config.js';
import type { AttestationRecord, Operation, OperationStatus, ReserveEntry } from './domain.js';
import type {
  BridgeAdmission, ClaimOptions, ClaimUpdate, DepositAddressRecord, DepositListFilter, HolderBalance,
  MintCaps, MintReserveResult,
  RedeemIntentRecord, RedeemRequestResult, ReserveDelta, ScanProgress, SettleEffect,
  StaleClaimRecovery, Store, TransferReserveResult,
} from './store.js';
import { hasRecordedPayout } from './store.js';
import type {
  BankDepositRecord, BigSaleRecord, DepositIntentRecord, PaymentEventRecord, PaymentIntentRecord,
} from './payments/types.js';

interface OperationRow {
  id: string;
  kind: Operation['kind'];
  asset_id: string;
  account: string;
  amount_raw: string;
  l1_amount_raw: string;
  status: OperationStatus;
  chain: string | null;
  tx_hash: string | null;
  log_index: number | null;
  idempotency_key: string | null;
  external_ref: string | null;
  destination: string | null;
  payout_ref: string | null;
  issuance_ref: string | null;
  payout_attempted_at: Date | null;
  attempts: number;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

const OPERATION_COLUMNS = `id, kind, asset_id, account, amount_raw, l1_amount_raw, status,
  chain, tx_hash, log_index, idempotency_key, external_ref, destination, payout_ref,
  issuance_ref, payout_attempted_at, attempts, error, created_at, updated_at`;

/** Placeholders for {@link OPERATION_COLUMNS}, shared by every insert path. */
const OPERATION_VALUES = '($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)';

/**
 * SQL twin of `hasUsablePayout`: an external payout needs a real Ethereum hash,
 * not merely one alphanumeric character. `[[:alnum:]]` and `'0x'/'pending'`
 * would otherwise agree with JavaScript only by accident.
 */
const USABLE_PAYOUT_SQL = `(payout_ref IS NOT NULL
  AND payout_ref COLLATE "C" ~ '[A-Za-z0-9]'
  AND (kind NOT IN ('withdrawal', 'redeem', 'transfer', 'wrap')
       OR payout_ref COLLATE "C" ~ '^0x[0-9a-fA-F]{64}$'))`;

/** SQL twin of `isAmbiguousClaim`: an unusable reference is never safe to retry. */
const AMBIGUOUS_CLAIM_SQL = `(NOT ${USABLE_PAYOUT_SQL}
  AND (payout_ref IS NOT NULL
       OR payout_attempted_at IS NOT NULL
       OR issuance_ref IS NOT DISTINCT FROM 'attempted'))`;

function operationParams(op: Operation): unknown[] {
  return [
    op.id, op.kind, op.assetId, op.account, op.amountRaw, op.l1AmountRaw, op.status,
    op.ref?.chain ?? null, op.ref?.txHash ?? null, op.ref?.logIndex ?? null,
    op.idempotencyKey ?? null, op.externalRef ?? null, op.destination ?? null,
    op.payoutRef ?? null, op.issuanceRef ?? null, op.payoutAttemptedAt ?? null,
    op.attempts, op.error ?? null, op.createdAt, op.updatedAt,
  ];
}

interface DepositAddressRow {
  asset_id: string;
  account: string;
  address: string;
  address_index: string;
  chain: string;
  created_at: Date;
}

function toDepositAddress(row: DepositAddressRow): DepositAddressRecord {
  return {
    assetId: row.asset_id,
    account: row.account,
    address: row.address,
    addressIndex: Number(row.address_index),
    chain: row.chain,
    createdAt: row.created_at.toISOString(),
  };
}

function toOperation(row: OperationRow): Operation {
  return {
    id: row.id,
    kind: row.kind,
    assetId: row.asset_id,
    account: row.account,
    amountRaw: row.amount_raw,
    l1AmountRaw: row.l1_amount_raw,
    status: row.status,
    ...(row.chain && row.tx_hash !== null && row.log_index !== null
      ? { ref: { chain: row.chain, txHash: row.tx_hash, logIndex: row.log_index } }
      : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.external_ref ? { externalRef: row.external_ref } : {}),
    ...(row.destination ? { destination: row.destination } : {}),
    ...(row.payout_ref !== null ? { payoutRef: row.payout_ref } : {}),
    ...(row.issuance_ref ? { issuanceRef: row.issuance_ref } : {}),
    ...(row.payout_attempted_at
      ? { payoutAttemptedAt: row.payout_attempted_at.toISOString() }
      : {}),
    attempts: row.attempts,
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

interface DepositIntentRow {
  reference: string;
  asset_id: string;
  account: string;
  status: DepositIntentRecord['status'];
  created_at: Date;
  expires_at: Date | null;
}

function toDepositIntent(row: DepositIntentRow): DepositIntentRecord {
  return {
    reference: row.reference,
    assetId: row.asset_id,
    account: row.account,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    ...(row.expires_at ? { expiresAt: row.expires_at.toISOString() } : {}),
  };
}

interface BankDepositRow {
  id: string;
  asset_id: string;
  bank_tx_id: string;
  reference: string | null;
  account: string | null;
  amount_raw: string;
  currency: 'USD';
  value_date: Date | null;
  sender_name: string | null;
  statement_hash: string | null;
  status: BankDepositRecord['status'];
  operation_id: string | null;
  created_at: Date;
}

function toBankDeposit(row: BankDepositRow): BankDepositRecord {
  return {
    id: row.id,
    assetId: row.asset_id,
    bankTxId: row.bank_tx_id,
    ...(row.reference ? { reference: row.reference } : {}),
    ...(row.account ? { account: row.account } : {}),
    amountRaw: row.amount_raw,
    currency: row.currency,
    ...(row.value_date ? { valueDate: row.value_date.toISOString().slice(0, 10) } : {}),
    ...(row.sender_name ? { senderName: row.sender_name } : {}),
    ...(row.statement_hash ? { statementHash: row.statement_hash } : {}),
    status: row.status,
    ...(row.operation_id ? { operationId: row.operation_id } : {}),
    createdAt: row.created_at.toISOString(),
  };
}

interface PaymentIntentRow {
  id: string;
  account: string;
  asset_id: string;
  provider: PaymentIntentRecord['provider'];
  method: PaymentIntentRecord['method'];
  amount_raw: string;
  fee_raw: string;
  provider_fee_raw: string;
  charge_raw: string | null;
  net_raw: string;
  currency: 'USD';
  status: PaymentIntentRecord['status'];
  provider_intent_id: string | null;
  provider_charge_id: string | null;
  checkout_url: string | null;
  idempotency_key: string | null;
  instant: boolean;
  metadata: Record<string, string> | null;
  operation_id: string | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
  error: string | null;
}

function toPaymentIntent(row: PaymentIntentRow): PaymentIntentRecord {
  return {
    id: row.id,
    account: row.account,
    assetId: row.asset_id,
    provider: row.provider,
    method: row.method,
    amountRaw: row.amount_raw,
    feeRaw: row.fee_raw,
    providerFeeRaw: row.provider_fee_raw ?? '0',
    chargeRaw: row.charge_raw ?? row.amount_raw,
    netRaw: row.net_raw,
    currency: row.currency,
    status: row.status,
    ...(row.provider_intent_id ? { providerIntentId: row.provider_intent_id } : {}),
    ...(row.provider_charge_id ? { providerChargeId: row.provider_charge_id } : {}),
    ...(row.checkout_url ? { checkoutUrl: row.checkout_url } : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    instant: row.instant,
    ...(row.metadata ? { metadata: row.metadata } : {}),
    ...(row.operation_id ? { operationId: row.operation_id } : {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(row.expires_at ? { expiresAt: row.expires_at.toISOString() } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

interface BigSaleRow {
  id: string;
  account: string;
  provider: BigSaleRecord['provider'];
  method: BigSaleRecord['method'];
  currency: 'CNY';
  amount_raw: string;
  fee_raw: string;
  charge_raw: string | null;
  big_amount_raw: string;
  price_raw_per_big: string;
  status: BigSaleRecord['status'];
  provider_intent_id: string | null;
  provider_charge_id: string | null;
  checkout_url: string | null;
  idempotency_key: string | null;
  operation_id: string | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
  error: string | null;
}

function toBigSale(row: BigSaleRow): BigSaleRecord {
  return {
    id: row.id,
    account: row.account,
    provider: row.provider,
    method: row.method,
    currency: row.currency,
    amountRaw: row.amount_raw,
    feeRaw: row.fee_raw ?? '0',
    chargeRaw: row.charge_raw ?? row.amount_raw,
    bigAmountRaw: row.big_amount_raw,
    priceRawPerBig: row.price_raw_per_big,
    status: row.status,
    ...(row.provider_intent_id ? { providerIntentId: row.provider_intent_id } : {}),
    ...(row.provider_charge_id ? { providerChargeId: row.provider_charge_id } : {}),
    ...(row.checkout_url ? { checkoutUrl: row.checkout_url } : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.operation_id ? { operationId: row.operation_id } : {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(row.expires_at ? { expiresAt: row.expires_at.toISOString() } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

export class PgStore implements Store {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /**
   * Upsert the configured assets. `operations.asset_id` and `reserves.asset_id`
   * are foreign keys, so this must run before the first write. Called from
   * `main.ts` on boot; safe to run repeatedly.
   */
  async seedAssets(assets: AssetConfig[]): Promise<void> {
    for (const asset of assets) {
      await this.pool.query(
        `INSERT INTO assets (asset_id, symbol, external_decimals, l1_decimals, max_supply_raw, max_mint_raw, enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (asset_id) DO UPDATE SET
           symbol = EXCLUDED.symbol,
           external_decimals = EXCLUDED.external_decimals,
           l1_decimals = EXCLUDED.l1_decimals,
           max_supply_raw = EXCLUDED.max_supply_raw,
           max_mint_raw = EXCLUDED.max_mint_raw,
           enabled = EXCLUDED.enabled`,
        [
          asset.assetId, asset.symbol, asset.externalDecimals, asset.l1Decimals,
          asset.maxSupplyRaw.toString(), asset.maxMintRaw.toString(), asset.enabled,
        ],
      );
    }
  }

  async saveOperation(op: Operation): Promise<void> {
    await this.pool.query(
      `INSERT INTO operations (${OPERATION_COLUMNS})
       VALUES ${OPERATION_VALUES}
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         attempts = EXCLUDED.attempts,
         error = EXCLUDED.error,
         external_ref = EXCLUDED.external_ref,
         destination = EXCLUDED.destination,
         payout_ref = CASE WHEN operations.payout_ref COLLATE "C" ~ '[A-Za-z0-9]'
           THEN operations.payout_ref ELSE EXCLUDED.payout_ref END,
         issuance_ref = EXCLUDED.issuance_ref,
         payout_attempted_at = EXCLUDED.payout_attempted_at,
         updated_at = EXCLUDED.updated_at`,
      operationParams(op),
    );
  }

  async getOperation(id: string): Promise<Operation | undefined> {
    const res = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operations WHERE id = $1`, [id],
    );
    return res.rows[0] ? toOperation(res.rows[0]) : undefined;
  }

  async findOperationByKey(key: string): Promise<Operation | undefined> {
    // key is `chain:txHash:logIndex`; the hash comparison is case-insensitive.
    const [chain, txHash, logIndex] = splitChainKey(key);
    const res = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operations
        WHERE chain = $1 AND lower(tx_hash) = lower($2) AND log_index = $3
        LIMIT 1`,
      [chain, txHash, logIndex],
    );
    return res.rows[0] ? toOperation(res.rows[0]) : undefined;
  }

  async findOperationByClientKey(key: string): Promise<Operation | undefined> {
    const res = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operations WHERE idempotency_key = $1 LIMIT 1`, [key],
    );
    return res.rows[0] ? toOperation(res.rows[0]) : undefined;
  }

  async listOperations(account: string, limit: number): Promise<Operation[]> {
    const res = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operations
        WHERE account = $1 ORDER BY created_at DESC LIMIT $2`,
      [account, clamp(limit)],
    );
    return res.rows.map(toOperation);
  }

  async listDeposits(
    account: string,
    assetId: string | undefined,
    limit: number,
    filter?: DepositListFilter,
  ): Promise<Operation[]> {
    const wantedChain = filter?.chain?.trim().toLowerCase() || null;
    const res = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operations
        WHERE account = $1 AND kind IN ('deposit', 'wrap', 'unwrap')
          AND ($2::text IS NULL OR lower(asset_id) = lower($2))
          AND ($4::text IS NULL OR lower(chain) = $4)
        ORDER BY created_at DESC LIMIT $3`,
      [account, assetId ?? null, clamp(limit), wantedChain],
    );
    return res.rows.map(toOperation);
  }

  async claimPending(limit: number, options: ClaimOptions = {}): Promise<Operation[]> {
    // One statement: the subquery locks pending rows and skips rows another
    // worker already claimed, so two executors cannot process the same op.
    // `updated_at` records the claim: stale-claim recovery measures from it.
    // `kinds: []` means "nothing is executable", not "everything" — an empty
    // list must never widen the claim.
    const kinds = options.kinds === undefined ? null : options.kinds;
    const res = await this.pool.query<OperationRow>(
      `UPDATE operations
          SET status = 'processing',
              attempts = attempts + 1,
              updated_at = COALESCE($3::timestamptz, now())
        WHERE id IN (
          SELECT id FROM operations
           WHERE status = 'pending'
             AND ($2::text[] IS NULL OR kind = ANY($2::text[])
                  OR ($4::boolean AND payout_ref COLLATE "C" ~ '[A-Za-z0-9]'))
             -- An outage defers unpaid chain-observed deposits at claim time, so
             -- a wall of them cannot occupy the batch and starve recorded
             -- payouts. An unwrap is verified with the same receipt/finality
             -- RPC, so it must be deferred too instead of failed.
             AND (NOT $5::boolean OR kind NOT IN ('deposit', 'unwrap')
                  OR payout_ref COLLATE "C" ~ '[A-Za-z0-9]')
           ORDER BY created_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING ${OPERATION_COLUMNS}`,
      [clamp(limit), kinds, options.now ?? null, options.includeRecordedPayouts === true,
        options.deferDeposits === true],
    );
    return res.rows.map(toOperation);
  }

  /**
   * Conditional requeue: the row must still be `failed` and, unless forced, not
   * ambiguous. Generation and signer references are never rewritten, so a stale
   * snapshot cannot reopen work another worker now owns.
   */
  async requeueOperation(id: string, now: string, allowAmbiguous: boolean): Promise<Operation | undefined> {
    const res = await this.pool.query<OperationRow>(
      `UPDATE operations
          SET status = 'pending', error = NULL, updated_at = $2
        WHERE id = $1 AND status = 'failed' AND ($3::boolean OR NOT ${AMBIGUOUS_CLAIM_SQL})
        RETURNING ${OPERATION_COLUMNS}`,
      [id, now, allowAmbiguous],
    );
    return res.rows[0] ? toOperation(res.rows[0]) : undefined;
  }

  /**
   * Terminal off-chain refund. The row must be unclaimed and carry no signer
   * evidence; a payout reference or attempt means a chain leg may exist, so it
   * must be reconciled first. A `refunded` row becomes non-claimable and is
   * excluded from the bridge custody sums.
   */
  async refundOperation(id: string, now: string): Promise<Operation | undefined> {
    const res = await this.pool.query<OperationRow>(
      `UPDATE operations
          SET status = 'refunded',
              error = 'external leg returned off-chain; this row must never be paid',
              updated_at = $2
        WHERE id = $1
          AND status IN ('pending', 'failed')
          AND (payout_ref IS NULL OR payout_ref COLLATE "C" !~ '[A-Za-z0-9]')
          AND payout_attempted_at IS NULL
        RETURNING ${OPERATION_COLUMNS}`,
      [id, now],
    );
    return res.rows[0] ? toOperation(res.rows[0]) : undefined;
  }

  /**
   * Reclaim rows a dead worker left claimed. A row with a **recorded** payout is
   * returned to `pending` so the executor can settle it without signing; only a
   * signer attempt **without** a reference is flagged for a human.
   */
  async recoverStaleClaims(olderThanIso: string, now: string): Promise<StaleClaimRecovery> {
    const res = await this.pool.query<{ flagged: boolean }>(
      `UPDATE operations
          SET status = CASE WHEN ${AMBIGUOUS_CLAIM_SQL} THEN 'failed' ELSE 'pending' END,
              error = CASE WHEN ${AMBIGUOUS_CLAIM_SQL}
                THEN 'worker stopped after the signer was started; reconcile before requeue'
                ELSE NULL END,
              updated_at = $2
        WHERE status = 'processing' AND updated_at < $1
        RETURNING (${AMBIGUOUS_CLAIM_SQL}) AS flagged`,
      [olderThanIso, now],
    );
    return {
      released: res.rows.filter((row) => !row.flagged).length,
      flagged: res.rows.filter((row) => row.flagged).length,
    };
  }

  async renewClaim(operationId: string, attempts: number): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE operations
          SET updated_at = now()
        WHERE id = $1 AND attempts = $2 AND status = 'processing'`,
      [operationId, attempts],
    );
    return res.rowCount === 1;
  }

  async saveClaim(op: ClaimUpdate): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE operations SET status=$3, error=$4, issuance_ref=$5,
                             payout_attempted_at=$6, updated_at=now()
        WHERE id=$1 AND attempts=$2 AND status='processing'`,
      [op.id, op.attempts, op.status, op.error ?? null, op.issuanceRef ?? null,
        op.payoutAttemptedAt ?? null],
    );
    return res.rowCount === 1;
  }

  async recordPayout(id: string, attempt: number, txHash: string): Promise<boolean> {
    // Same rule as MemoryStore and the SQL predicates: a reference without an
    // ASCII alphanumeric character is not evidence. Reject it before journalling
    // or writing it to the row, so a bad signer response cannot settle a payout.
    if (!hasRecordedPayout({ payoutRef: txHash })) throw new Error('invalid payout receipt');
    // One statement: always journal the hash, but never overwrite a different
    // result or change status on behalf of a worker that lost ownership.
    const result = await this.pool.query<{status: OperationStatus}>(`WITH receipt AS (
      INSERT INTO payout_receipts(operation_id, attempt, tx_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING
    ) UPDATE operations SET payout_ref=$3 WHERE id=$1 AND attempts=$2
      AND (payout_ref IS NULL OR payout_ref COLLATE "C" !~ '[A-Za-z0-9]' OR payout_ref=$3) RETURNING status`, [id, attempt, txHash]);
    return result.rows[0]?.status === 'processing';
  }

  async unresolvedFailures(): Promise<number> {
    const result = await this.pool.query(`SELECT count(*) FROM operations o WHERE status='failed'
      OR EXISTS (SELECT 1 FROM payout_receipts r WHERE r.operation_id=o.id AND r.tx_hash IS DISTINCT FROM o.payout_ref)`);
    return Number(result.rows[0].count);
  }

  async listOperationsByStatus(status: OperationStatus, limit: number): Promise<Operation[]> {
    const res = await this.pool.query<OperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM operations
        WHERE status = $1 ORDER BY created_at ASC LIMIT $2`,
      [status, clamp(limit)],
    );
    return res.rows.map(toOperation);
  }

  async getReserve(assetId: string): Promise<ReserveEntry | undefined> {
    const res = await this.pool.query<{
      asset_id: string; reserve_raw: string; supply_raw: string; dust_raw: string;
    }>(
      `SELECT asset_id, reserve_raw, supply_raw, dust_raw FROM reserves WHERE asset_id = $1`,
      [assetId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      assetId: row.asset_id,
      reserveRaw: BigInt(row.reserve_raw),
      supplyRaw: BigInt(row.supply_raw),
      dustRaw: BigInt(row.dust_raw),
    };
  }

  async putReserve(entry: ReserveEntry): Promise<void> {
    // The CHECK (supply_raw <= reserve_raw) makes an over-issue a database error,
    // not a silently stored inconsistency.
    await this.pool.query(
      `INSERT INTO reserves (asset_id, reserve_raw, supply_raw, dust_raw, updated_at)
       VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (asset_id) DO UPDATE SET
         reserve_raw = EXCLUDED.reserve_raw,
         supply_raw = EXCLUDED.supply_raw,
         dust_raw = EXCLUDED.dust_raw,
         updated_at = now()`,
      [entry.assetId, entry.reserveRaw.toString(), entry.supplyRaw.toString(), entry.dustRaw.toString()],
    );
  }

  async listReserves(): Promise<ReserveEntry[]> {
    const res = await this.pool.query<{
      asset_id: string; reserve_raw: string; supply_raw: string; dust_raw: string;
    }>(`SELECT asset_id, reserve_raw, supply_raw, dust_raw FROM reserves ORDER BY asset_id`);
    return res.rows.map((row) => ({
      assetId: row.asset_id,
      reserveRaw: BigInt(row.reserve_raw),
      supplyRaw: BigInt(row.supply_raw),
      dustRaw: BigInt(row.dust_raw),
    }));
  }

  async getHolderBalance(assetId: string, account: string): Promise<HolderBalance | undefined> {
    const res = await this.pool.query<{
      asset_id: string; account: string; available_raw: string; pending_raw: string;
    }>(
      `SELECT asset_id, account, available_raw, pending_raw
         FROM holder_balances WHERE asset_id = $1 AND account = $2`,
      [assetId, account],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      assetId: row.asset_id,
      account: row.account,
      availableRaw: BigInt(row.available_raw),
      pendingRaw: BigInt(row.pending_raw),
    };
  }

  async putHolderBalance(balance: HolderBalance): Promise<void> {
    await this.pool.query(
      `INSERT INTO holder_balances (asset_id, account, available_raw, pending_raw, updated_at)
       VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (asset_id, account) DO UPDATE SET
         available_raw = EXCLUDED.available_raw,
         pending_raw = EXCLUDED.pending_raw,
         updated_at = now()`,
      [balance.assetId, balance.account, balance.availableRaw.toString(), balance.pendingRaw.toString()],
    );
  }

  async latestAttestation(assetId: string): Promise<AttestationRecord | undefined> {
    const res = await this.pool.query<{
      asset_id: string; version: string; reserve_raw: string; supply_raw: string;
      document_hash: string; published_at: Date;
    }>(
      `SELECT asset_id, version, reserve_raw, supply_raw, document_hash, published_at
         FROM attestations WHERE asset_id = $1 ORDER BY version DESC LIMIT 1`,
      [assetId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      assetId: row.asset_id,
      version: Number(row.version),
      reserveRaw: BigInt(row.reserve_raw),
      supplyRaw: BigInt(row.supply_raw),
      documentHash: row.document_hash,
      publishedAt: row.published_at.toISOString(),
    };
  }

  async putAttestation(record: AttestationRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO attestations (asset_id, version, reserve_raw, supply_raw, document_hash, published_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (asset_id, version) DO NOTHING`,
      [
        record.assetId, record.version, record.reserveRaw.toString(),
        record.supplyRaw.toString(), record.documentHash, record.publishedAt,
      ],
    );
  }

  async putDepositAddress(record: DepositAddressRecord): Promise<boolean> {
    // Any of the three unique constraints can reject the row; `DO NOTHING`
    // turns the allocation race into a retry signal instead of an exception.
    const res = await this.pool.query(
      `INSERT INTO deposit_addresses (asset_id, account, address, address_index, chain, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING
       RETURNING asset_id`,
      [
        record.assetId, record.account, record.address.toLowerCase(),
        record.addressIndex, record.chain, record.createdAt,
      ],
    );
    return res.rowCount === 1;
  }

  async putRedeemIntent(record: RedeemIntentRecord): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO redeem_intents
         (asset_id, account, nonce, intent_hash, destination, amount_raw, expiry, operation_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT DO NOTHING
       RETURNING asset_id`,
      [
        record.assetId, record.account, record.nonce, record.intentHash,
        record.destination, record.amountRaw, record.expiry, record.operationId, record.createdAt,
      ],
    );
    return res.rowCount === 1;
  }

  async getDepositAddress(assetId: string, account: string): Promise<DepositAddressRecord | undefined> {
    const res = await this.pool.query<DepositAddressRow>(
      `SELECT asset_id, account, address, address_index, chain, created_at
         FROM deposit_addresses WHERE asset_id = $1 AND account = $2`,
      [assetId, account],
    );
    return res.rows[0] ? toDepositAddress(res.rows[0]) : undefined;
  }

  async findAccountByDepositAddress(assetId: string, address: string): Promise<string | undefined> {
    const res = await this.pool.query<{ account: string }>(
      `SELECT account FROM deposit_addresses
        WHERE asset_id = $1 AND lower(address) = lower($2)
        LIMIT 1`,
      [assetId, address],
    );
    return res.rows[0]?.account;
  }

  async listDepositAddresses(assetId: string): Promise<DepositAddressRecord[]> {
    const res = await this.pool.query<DepositAddressRow>(
      `SELECT asset_id, account, address, address_index, chain, created_at
         FROM deposit_addresses WHERE asset_id = $1 ORDER BY address_index ASC`,
      [assetId],
    );
    return res.rows.map(toDepositAddress);
  }

  async nextDepositIndex(): Promise<number> {
    const res = await this.pool.query<{ next: string }>(
      `SELECT COALESCE(MAX(address_index), -1) + 1 AS next FROM deposit_addresses`,
    );
    return Number(res.rows[0]?.next ?? 0);
  }

  async getScanCursor(chain: string): Promise<number | undefined> {
    const res = await this.pool.query<{ block: string }>(
      `SELECT block FROM scan_cursors WHERE chain = $1`, [chain],
    );
    const row = res.rows[0];
    return row ? Number(row.block) : undefined;
  }

  async putScanCursor(chain: string, block: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO scan_cursors (chain, block, updated_at) VALUES ($1,$2,now())
       ON CONFLICT (chain) DO UPDATE SET block = EXCLUDED.block, updated_at = now()`,
      [chain, Math.max(0, Math.trunc(block))],
    );
  }

  async getScanProgress(chain: string): Promise<ScanProgress | undefined> {
    const res = await this.pool.query<{
      window_from: string; window_to: string; next_batch: number;
      plan_fingerprint: string | null; plan_json: string | null;
    }>(
      `SELECT window_from, window_to, next_batch, plan_fingerprint, plan_json
         FROM scan_progress WHERE chain = $1`, [chain],
    );
    const row = res.rows[0];
    return row ? {
      windowFrom: Number(row.window_from),
      windowTo: Number(row.window_to),
      nextBatch: Number(row.next_batch),
      ...(row.plan_fingerprint ? { planFingerprint: row.plan_fingerprint } : {}),
      ...(row.plan_json ? { plan: row.plan_json } : {}),
    } : undefined;
  }

  async putScanProgress(chain: string, progress: ScanProgress): Promise<void> {
    await this.pool.query(
      `INSERT INTO scan_progress
         (chain, window_from, window_to, next_batch, plan_fingerprint, plan_json, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())
       ON CONFLICT (chain) DO UPDATE SET
         window_from = EXCLUDED.window_from,
         window_to = EXCLUDED.window_to,
         next_batch = EXCLUDED.next_batch,
         -- A per-batch checkpoint omits the plan/fingerprint; keep the open
         -- window's stored plan instead of nulling it.
         plan_fingerprint = COALESCE(EXCLUDED.plan_fingerprint, scan_progress.plan_fingerprint),
         plan_json = COALESCE(EXCLUDED.plan_json, scan_progress.plan_json),
         updated_at = now()`,
      [chain, Math.max(0, Math.trunc(progress.windowFrom)),
        Math.max(0, Math.trunc(progress.windowTo)), Math.max(0, Math.trunc(progress.nextBatch)),
        progress.planFingerprint ?? null, progress.plan ?? null],
    );
  }

  async clearScanProgress(chain: string): Promise<void> {
    await this.pool.query(`DELETE FROM scan_progress WHERE chain = $1`, [chain]);
  }

  /**
   * Reserve credit + operation insert in one transaction. The old two-step
   * write could leave the reserve credited with no operation row, and the next
   * pass (idempotent only on the operation) credited it again.
   */
  async creditDeposit(delta: ReserveDelta, op: Operation): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO operations (${OPERATION_COLUMNS})
         VALUES ${OPERATION_VALUES}
         ON CONFLICT DO NOTHING
         RETURNING id`,
        operationParams(op),
      );
      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return false;
      }
      if (delta.reserveDeltaRaw > 0n || delta.dustDeltaRaw > 0n) {
        // Upsert: the first deposit for an asset may arrive before any reserve
        // row exists. `EXCLUDED` carries the delta, so a conflict adds to the
        // stored value instead of overwriting it.
        await client.query(
          `INSERT INTO reserves (asset_id, reserve_raw, supply_raw, dust_raw, updated_at)
           VALUES ($1,$2,0,$3,now())
           ON CONFLICT (asset_id) DO UPDATE SET
             reserve_raw = reserves.reserve_raw + EXCLUDED.reserve_raw,
             dust_raw = reserves.dust_raw + EXCLUDED.dust_raw,
             updated_at = now()`,
          [delta.assetId, delta.reserveDeltaRaw.toString(), delta.dustDeltaRaw.toString()],
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async createDepositIntent(record: DepositIntentRecord): Promise<DepositIntentRecord> {
    await this.pool.query(
      `INSERT INTO deposit_intents (reference, asset_id, account, status, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [
        record.reference, record.assetId, record.account, record.status,
        record.createdAt, record.expiresAt ?? null,
      ],
    );
    // The partial unique index on the open (asset, account) row makes a
    // concurrent create collapse to the winner.
    const res = await this.pool.query<DepositIntentRow>(
      `SELECT reference, asset_id, account, status, created_at, expires_at
         FROM deposit_intents
        WHERE asset_id = $1 AND account = $2 AND status = 'open'
        ORDER BY created_at DESC
        LIMIT 1`,
      [record.assetId, record.account],
    );
    return res.rows[0] ? toDepositIntent(res.rows[0]) : record;
  }

  async getDepositIntent(reference: string): Promise<DepositIntentRecord | undefined> {
    const res = await this.pool.query<DepositIntentRow>(
      `SELECT reference, asset_id, account, status, created_at, expires_at
         FROM deposit_intents WHERE reference = $1`,
      [reference],
    );
    return res.rows[0] ? toDepositIntent(res.rows[0]) : undefined;
  }

  async markDepositIntentUsed(reference: string): Promise<void> {
    await this.pool.query(
      `UPDATE deposit_intents SET status = 'used' WHERE reference = $1 AND status = 'open'`,
      [reference],
    );
  }

  async putBankDeposit(record: BankDepositRecord): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO bank_deposits
         (id, asset_id, bank_tx_id, reference, account, amount_raw, currency,
          value_date, sender_name, statement_hash, status, operation_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (asset_id, bank_tx_id) DO NOTHING
       RETURNING id`,
      [
        record.id, record.assetId, record.bankTxId, record.reference ?? null,
        record.account ?? null, record.amountRaw, record.currency,
        record.valueDate ?? null, record.senderName ?? null,
        record.statementHash ?? null, record.status, record.operationId ?? null,
        record.createdAt,
      ],
    );
    return res.rowCount === 1;
  }

  async getBankDeposit(assetId: string, bankTxId: string): Promise<BankDepositRecord | undefined> {
    const res = await this.pool.query<BankDepositRow>(
      `SELECT id, asset_id, bank_tx_id, reference, account, amount_raw, currency,
              value_date, sender_name, statement_hash, status, operation_id, created_at
         FROM bank_deposits
        WHERE asset_id = $1 AND bank_tx_id = $2`,
      [assetId, bankTxId],
    );
    return res.rows[0] ? toBankDeposit(res.rows[0]) : undefined;
  }

  async creditBankDeposit(
    record: BankDepositRecord,
    op: Operation,
    delta: ReserveDelta,
  ): Promise<'credited' | 'duplicate'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the bank row first. An `unmatched` line may be promoted by the
      // operator; a credited/rejected line is terminal. The operation must be
      // inserted BEFORE `bank_deposits.operation_id` is written (FK).
      const existing = await client.query<{ status: BankDepositRecord['status'] }>(
        `SELECT status FROM bank_deposits
          WHERE asset_id = $1 AND bank_tx_id = $2
          FOR UPDATE`,
        [record.assetId, record.bankTxId],
      );
      const status = existing.rows[0]?.status;
      if (status === 'credited' || status === 'rejected') {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      const inserted = await client.query(
        `INSERT INTO operations (${OPERATION_COLUMNS})
         VALUES ${OPERATION_VALUES}
         ON CONFLICT DO NOTHING
         RETURNING id`,
        operationParams(op),
      );
      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      let bank;
      if (status === 'unmatched' || status === 'matched') {
        bank = await client.query(
          `UPDATE bank_deposits
              SET status = 'credited', operation_id = $3, account = $4, reference = $5,
                  amount_raw = $6, currency = $7, value_date = $8, sender_name = $9,
                  statement_hash = $10
            WHERE asset_id = $1 AND bank_tx_id = $2
            RETURNING id`,
          [
            record.assetId, record.bankTxId, op.id, record.account ?? null,
            record.reference ?? null, record.amountRaw, record.currency,
            record.valueDate ?? null, record.senderName ?? null,
            record.statementHash ?? null,
          ],
        );
      } else {
        bank = await client.query(
          `INSERT INTO bank_deposits
             (id, asset_id, bank_tx_id, reference, account, amount_raw, currency,
              value_date, sender_name, statement_hash, status, operation_id, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'credited',$11,$12)
           ON CONFLICT (asset_id, bank_tx_id) DO NOTHING
           RETURNING id`,
          [
            record.id, record.assetId, record.bankTxId, record.reference ?? null,
            record.account ?? null, record.amountRaw, record.currency,
            record.valueDate ?? null, record.senderName ?? null,
            record.statementHash ?? null, op.id, record.createdAt,
          ],
        );
      }
      if (bank.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      await client.query(
        `INSERT INTO reserves (asset_id, reserve_raw, supply_raw, dust_raw, updated_at)
         VALUES ($1,$2,0,$3,now())
         ON CONFLICT (asset_id) DO UPDATE SET
           reserve_raw = reserves.reserve_raw + EXCLUDED.reserve_raw,
           dust_raw = reserves.dust_raw + EXCLUDED.dust_raw,
           updated_at = now()`,
        [delta.assetId, delta.reserveDeltaRaw.toString(), delta.dustDeltaRaw.toString()],
      );
      if (record.reference) {
        await client.query(
          `UPDATE deposit_intents SET status = 'used'
            WHERE reference = $1 AND status = 'open'`,
          [record.reference],
        );
      }
      await client.query('COMMIT');
      return 'credited';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async createPaymentIntent(
    record: PaymentIntentRecord,
  ): Promise<{ record: PaymentIntentRecord; created: boolean }> {
    if (record.idempotencyKey) {
      const existing = await this.pool.query<PaymentIntentRow>(
        `SELECT * FROM payment_intents
          WHERE account = $1 AND asset_id = $2 AND idempotency_key = $3`,
        [record.account, record.assetId, record.idempotencyKey],
      );
      if (existing.rows[0]) return { record: toPaymentIntent(existing.rows[0]), created: false };
    }
    const inserted = await this.pool.query<PaymentIntentRow>(
      `INSERT INTO payment_intents
         (id, account, asset_id, provider, method, amount_raw, fee_raw,
          provider_fee_raw, charge_raw, net_raw, currency, status,
          provider_intent_id, provider_charge_id, checkout_url,
          idempotency_key, instant, metadata, operation_id, created_at, updated_at,
          expires_at, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [
        record.id, record.account, record.assetId, record.provider, record.method,
        record.amountRaw, record.feeRaw, record.providerFeeRaw ?? '0',
        record.chargeRaw ?? record.amountRaw, record.netRaw, record.currency,
        record.status, record.providerIntentId ?? null, record.providerChargeId ?? null,
        record.checkoutUrl ?? null, record.idempotencyKey ?? null, record.instant,
        JSON.stringify(record.metadata ?? {}), record.operationId ?? null,
        record.createdAt, record.updatedAt, record.expiresAt ?? null, record.error ?? null,
      ],
    );
    if (inserted.rows[0]) return { record: toPaymentIntent(inserted.rows[0]), created: true };
    const existing = await this.pool.query<PaymentIntentRow>(
      `SELECT * FROM payment_intents WHERE id = $1`, [record.id],
    );
    return { record: toPaymentIntent(existing.rows[0]!), created: false };
  }

  async getPaymentIntent(id: string): Promise<PaymentIntentRecord | undefined> {
    const res = await this.pool.query<PaymentIntentRow>(
      `SELECT * FROM payment_intents WHERE id = $1`, [id],
    );
    return res.rows[0] ? toPaymentIntent(res.rows[0]) : undefined;
  }

  async findPaymentIntentByProvider(
    provider: PaymentIntentRecord['provider'],
    providerIntentId: string,
  ): Promise<PaymentIntentRecord | undefined> {
    const res = await this.pool.query<PaymentIntentRow>(
      `SELECT * FROM payment_intents
        WHERE provider = $1
          AND (provider_intent_id = $2 OR provider_charge_id = $2)
        LIMIT 1`,
      [provider, providerIntentId],
    );
    return res.rows[0] ? toPaymentIntent(res.rows[0]) : undefined;
  }

  async savePaymentIntent(record: PaymentIntentRecord): Promise<void> {
    await this.pool.query(
      `UPDATE payment_intents SET
         status = $2,
         provider_intent_id = $3,
         provider_charge_id = $4,
         checkout_url = $5,
         metadata = $6,
         operation_id = $7,
         updated_at = $8,
         expires_at = $9,
         error = $10
       WHERE id = $1`,
      [
        record.id, record.status, record.providerIntentId ?? null,
        record.providerChargeId ?? null, record.checkoutUrl ?? null,
        JSON.stringify(record.metadata ?? {}), record.operationId ?? null,
        record.updatedAt, record.expiresAt ?? null, record.error ?? null,
      ],
    );
  }

  async recordPaymentEvent(event: PaymentEventRecord): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO payment_events
         (provider, provider_event_id, event_type, payload, signature_ok, received_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING id`,
      [
        event.provider, event.providerEventId, event.eventType,
        JSON.stringify(event.payload), event.signatureOk, event.receivedAt,
      ],
    );
    return res.rowCount === 1;
  }

  async getPaymentEvent(
    provider: PaymentEventRecord['provider'],
    providerEventId: string,
  ): Promise<PaymentEventRecord | undefined> {
    const res = await this.pool.query<{
      provider: PaymentEventRecord['provider'];
      provider_event_id: string;
      event_type: string;
      payload: unknown;
      signature_ok: boolean;
      received_at: Date;
      processed_at: Date | null;
      error: string | null;
    }>(
      `SELECT provider, provider_event_id, event_type, payload, signature_ok,
              received_at, processed_at, error
         FROM payment_events
        WHERE provider = $1 AND provider_event_id = $2`,
      [provider, providerEventId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      provider: row.provider,
      providerEventId: row.provider_event_id,
      eventType: row.event_type,
      payload: row.payload,
      signatureOk: row.signature_ok,
      receivedAt: row.received_at.toISOString(),
      ...(row.processed_at ? { processedAt: row.processed_at.toISOString() } : {}),
      ...(row.error ? { error: row.error } : {}),
    };
  }

  async markPaymentEventProcessed(
    provider: PaymentEventRecord['provider'],
    providerEventId: string,
    error?: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE payment_events
          SET processed_at = now(), error = $3
        WHERE provider = $1 AND provider_event_id = $2`,
      [provider, providerEventId, error ?? null],
    );
  }

  async creditPaymentDeposit(
    record: PaymentIntentRecord,
    op: Operation,
    delta: ReserveDelta,
  ): Promise<'credited' | 'duplicate'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ status: PaymentIntentRecord['status']; operation_id: string | null }>(
        `SELECT status, operation_id FROM payment_intents WHERE id = $1 FOR UPDATE`,
        [record.id],
      );
      const row = current.rows[0];
      if (!row) throw new Error(`unknown payment intent: ${record.id}`);
      if (row.status === 'succeeded' && row.operation_id) {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      const inserted = await client.query(
        `INSERT INTO operations (${OPERATION_COLUMNS})
         VALUES ${OPERATION_VALUES}
         ON CONFLICT DO NOTHING
         RETURNING id`,
        operationParams(op),
      );
      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      await client.query(
        `INSERT INTO reserves (asset_id, reserve_raw, supply_raw, dust_raw, updated_at)
         VALUES ($1,$2,0,$3,now())
         ON CONFLICT (asset_id) DO UPDATE SET
           reserve_raw = reserves.reserve_raw + EXCLUDED.reserve_raw,
           dust_raw = reserves.dust_raw + EXCLUDED.dust_raw,
           updated_at = now()`,
        [delta.assetId, delta.reserveDeltaRaw.toString(), delta.dustDeltaRaw.toString()],
      );
      await client.query(
        `UPDATE payment_intents SET
           status = 'succeeded',
           operation_id = $2,
           provider_charge_id = COALESCE($3, provider_charge_id),
           updated_at = $4
         WHERE id = $1`,
        [record.id, op.id, record.providerChargeId ?? null, record.updatedAt],
      );
      await client.query('COMMIT');
      return 'credited';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async createBigSale(
    record: BigSaleRecord,
  ): Promise<{ record: BigSaleRecord; created: boolean }> {
    if (record.idempotencyKey) {
      const existing = await this.pool.query<BigSaleRow>(
        `SELECT * FROM big_sales WHERE account = $1 AND idempotency_key = $2`,
        [record.account, record.idempotencyKey],
      );
      if (existing.rows[0]) return { record: toBigSale(existing.rows[0]), created: false };
    }
    const inserted = await this.pool.query<BigSaleRow>(
      `INSERT INTO big_sales
         (id, account, provider, method, currency, amount_raw, fee_raw,
          charge_raw, big_amount_raw, price_raw_per_big, status,
          provider_intent_id, provider_charge_id,
          checkout_url, idempotency_key, operation_id, created_at, updated_at,
          expires_at, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        record.id, record.account, record.provider, record.method, record.currency,
        record.amountRaw, record.feeRaw ?? '0', record.chargeRaw ?? record.amountRaw,
        record.bigAmountRaw, record.priceRawPerBig, record.status,
        record.providerIntentId ?? null, record.providerChargeId ?? null,
        record.checkoutUrl ?? null, record.idempotencyKey ?? null,
        record.operationId ?? null, record.createdAt, record.updatedAt,
        record.expiresAt ?? null, record.error ?? null,
      ],
    );
    if (inserted.rows[0]) return { record: toBigSale(inserted.rows[0]), created: true };
    // A concurrent retry can win either the primary key or the
    // (account, idempotency_key) unique index; return the winner instead of
    // turning an idempotent replay into a 500.
    const existing = record.idempotencyKey
      ? await this.pool.query<BigSaleRow>(
        `SELECT * FROM big_sales WHERE account = $1 AND idempotency_key = $2`,
        [record.account, record.idempotencyKey],
      )
      : await this.pool.query<BigSaleRow>(
        `SELECT * FROM big_sales WHERE id = $1`, [record.id],
      );
    if (!existing.rows[0]) throw new Error(`could not persist big sale: ${record.id}`);
    return { record: toBigSale(existing.rows[0]), created: false };
  }

  async getBigSale(id: string): Promise<BigSaleRecord | undefined> {
    const res = await this.pool.query<BigSaleRow>(
      `SELECT * FROM big_sales WHERE id = $1`, [id],
    );
    return res.rows[0] ? toBigSale(res.rows[0]) : undefined;
  }

  async findBigSaleByProvider(
    provider: BigSaleRecord['provider'],
    providerIntentId: string,
  ): Promise<BigSaleRecord | undefined> {
    const res = await this.pool.query<BigSaleRow>(
      `SELECT * FROM big_sales
        WHERE provider = $1
          AND (provider_intent_id = $2 OR provider_charge_id = $2)
        LIMIT 1`,
      [provider, providerIntentId],
    );
    return res.rows[0] ? toBigSale(res.rows[0]) : undefined;
  }

  async findBigSaleByOperation(operationId: string): Promise<BigSaleRecord | undefined> {
    const res = await this.pool.query<BigSaleRow>(
      `SELECT * FROM big_sales WHERE operation_id = $1 LIMIT 1`, [operationId],
    );
    return res.rows[0] ? toBigSale(res.rows[0]) : undefined;
  }

  async listBigSales(account: string, limit: number): Promise<BigSaleRecord[]> {
    const res = await this.pool.query<BigSaleRow>(
      `SELECT * FROM big_sales
        WHERE account = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [account, clamp(limit)],
    );
    return res.rows.map(toBigSale);
  }

  async saveBigSale(record: BigSaleRecord): Promise<void> {
    // A stale webhook read must never clear a paid/risk sale's operation link,
    // payment ids or status. The status CASE mirrors guardBigSaleStatus in
    // payments/types.ts; COALESCE keeps fields a newer event already filled.
    await this.pool.query(
      `UPDATE big_sales SET
         status = CASE
           WHEN (operation_id IS NOT NULL OR status = 'paid')
                AND $2 NOT IN ('paid', 'refunded', 'disputed') THEN status
           WHEN status IN ('refunded', 'disputed')
                AND $2 NOT IN ('refunded', 'disputed') THEN status
           ELSE $2
         END,
         provider_intent_id = COALESCE($3, provider_intent_id),
         provider_charge_id = COALESCE($4, provider_charge_id),
         checkout_url = COALESCE($5, checkout_url),
         operation_id = COALESCE($6, operation_id),
         updated_at = $7,
         expires_at = $8,
         error = $9
       WHERE id = $1`,
      [
        record.id, record.status, record.providerIntentId ?? null,
        record.providerChargeId ?? null, record.checkoutUrl ?? null,
        record.operationId ?? null, record.updatedAt, record.expiresAt ?? null,
        record.error ?? null,
      ],
    );
  }

  async completeBigSale(
    record: BigSaleRecord,
    op: Operation,
  ): Promise<'credited' | 'duplicate'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ status: BigSaleRecord['status']; operation_id: string | null }>(
        `SELECT status, operation_id FROM big_sales WHERE id = $1 FOR UPDATE`,
        [record.id],
      );
      const row = current.rows[0];
      if (!row) throw new Error(`unknown big sale: ${record.id}`);
      if (row.operation_id || row.status === 'paid'
        || row.status === 'refunded' || row.status === 'disputed'
        || row.status === 'failed' || row.status === 'expired') {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      const inserted = await client.query(
        `INSERT INTO operations (${OPERATION_COLUMNS})
         VALUES ${OPERATION_VALUES}
         ON CONFLICT DO NOTHING
         RETURNING id`,
        operationParams(op),
      );
      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'duplicate';
      }
      await client.query(
        `UPDATE big_sales SET
           status = 'paid',
           operation_id = $2,
           provider_charge_id = COALESCE($3, provider_charge_id),
           updated_at = $4,
           error = NULL
         WHERE id = $1`,
        [record.id, op.id, record.providerChargeId ?? null, record.updatedAt],
      );
      await client.query('COMMIT');
      return 'credited';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * One transaction: insert the operation first, reserve the nonce/hash,
   * then debit the balance when it covers the amount. A worker can
   * never claim the operation before the debit is committed.
   */
  async putRedeemRequest(
    record: RedeemIntentRecord,
    op: Operation,
    debitRaw: bigint,
    options: { reserveDeltaRaw?: bigint; admission?: BridgeAdmission } = {},
  ): Promise<RedeemRequestResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (options.admission) {
        // Serialize admission per asset: two concurrent wraps must not both read
        // the same admitted set. The other path that mints (executor) takes its
        // own reservation; this lock only orders the HTTP admissions.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`bridge-admit:${record.assetId}`]);
        // One cap-reserving definition shared with
        // `sumCapReservingBridgeMints` (and therefore with `/bridge/status`
        // headroom): every unsettled wrap whose mint may still land, including
        // a `failed` one with a recorded payout that will be retried.
        const reserved = await client.query<{ total: string }>(
          `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
            WHERE asset_id = $1
              AND kind = 'wrap'
              AND status <> 'completed'
              AND status <> 'refunded'`,
          [record.assetId],
        );
        const inFlight = BigInt(reserved.rows[0]?.total ?? '0');
        if (options.admission.onChainRaw + inFlight + BigInt(record.amountRaw) > options.admission.maxSupplyRaw) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'exceeds-cap' };
        }
      }
      const insertedOp = await client.query(
        `INSERT INTO operations (${OPERATION_COLUMNS})
         VALUES ${OPERATION_VALUES}
         ON CONFLICT DO NOTHING
         RETURNING id`,
        operationParams(op),
      );
      if (insertedOp.rowCount !== 1) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'replay' };
      }
      const insertedIntent = await client.query(
        `INSERT INTO redeem_intents
           (asset_id, account, nonce, intent_hash, destination, amount_raw, expiry, operation_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT DO NOTHING
         RETURNING asset_id`,
        [
          record.assetId, record.account, record.nonce, record.intentHash,
          record.destination, record.amountRaw, record.expiry, record.operationId, record.createdAt,
        ],
      );
      if (insertedIntent.rowCount !== 1) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'replay' };
      }
      const reserveDelta = options.reserveDeltaRaw ?? 0n;
      if (reserveDelta > 0n) {
        // A wrap is backed by L1 value already observed. Credit it in the same
        // transaction as the intent and operation, never in a second write.
        await client.query(
          `INSERT INTO reserves (asset_id, reserve_raw, supply_raw, dust_raw, updated_at)
           VALUES ($1,$2,0,0,now())
           ON CONFLICT (asset_id) DO UPDATE SET
             reserve_raw = reserves.reserve_raw + EXCLUDED.reserve_raw,
             updated_at = now()`,
          [record.assetId, reserveDelta.toString()],
        );
      }
      const debit = await client.query(
          `UPDATE holder_balances
              SET available_raw = available_raw - $3,
                  pending_raw = pending_raw + $3,
                  updated_at = now()
            WHERE asset_id = $1 AND account = $2 AND available_raw >= $3`,
          [record.assetId, record.account, debitRaw.toString()],
        );
      await client.query('COMMIT');
      return { ok: true, debited: debit.rowCount === 1 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      // A lost race on either unique index is a replay, not a 500.
      if ((error as { code?: string }).code === '23505') return { ok: false, reason: 'replay' };
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lock order matches settlement: operation before holder. The new operation
   * is invisible until its conditional debit commits in the same transaction.
   */
  async putTransfer(op: Operation, debitRaw: bigint): Promise<TransferReserveResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO operations (${OPERATION_COLUMNS})
         VALUES ${OPERATION_VALUES}
         ON CONFLICT DO NOTHING
         RETURNING id`,
        operationParams(op),
      );
      if (inserted.rowCount !== 1) {
        await client.query('ROLLBACK');
        return 'replay';
      }
      const debit = await client.query(`UPDATE holder_balances
        SET available_raw=available_raw-$3, pending_raw=pending_raw+$3, updated_at=now()
        WHERE asset_id=$1 AND account=$2 AND available_raw >= $3`, [op.assetId, op.account, debitRaw.toString()]);
      if (!debit.rowCount) {
        await client.query('ROLLBACK');
        return 'insufficient';
      }
      await client.query('COMMIT');
      return 'reserved';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if ((error as { code?: string }).code === '23505') return 'replay';
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Reserve mint capacity before the signer runs. The reserve row is locked so
   * two workers cannot both read the same headroom; reservations are counted
   * against `supply_raw` and the caps. Idempotent per operation id.
   */
  async reserveMint(
    operationId: string,
    assetId: string,
    amountRaw: bigint,
    caps: MintCaps,
    expectedClaim?: number,
  ): Promise<MintReserveResult> {
    if (amountRaw <= 0n || amountRaw > caps.maxMintRaw) return 'exceeds';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (expectedClaim !== undefined) {
        const owner = await client.query(`SELECT id FROM operations
          WHERE id=$1 AND status='processing' AND attempts=$2 FOR UPDATE`, [operationId, expectedClaim]);
        if (!owner.rowCount) {
          await client.query('ROLLBACK');
          return 'claim-lost';
        }
      }
      // Lock the reserve before checking idempotency: two concurrent
      // requeues of the same operation must not count its slot twice.
      const reserve = await client.query<{ reserve_raw: string; supply_raw: string }>(
        `SELECT reserve_raw, supply_raw FROM reserves WHERE asset_id = $1 FOR UPDATE`,
        [assetId],
      );
      const row = reserve.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return 'exceeds';
      }
      const existing = await client.query(
        `SELECT 1 FROM mint_reservations WHERE operation_id = $1`, [operationId],
      );
      if (existing.rowCount === 1) {
        await client.query('COMMIT');
        return 'reserved';
      }
      const pending = await client.query<{ total: string }>(
        `SELECT COALESCE(SUM(amount_raw), 0) AS total
           FROM mint_reservations WHERE asset_id = $1`,
        [assetId],
      );
      const after = BigInt(row.supply_raw) + BigInt(pending.rows[0]?.total ?? '0') + amountRaw;
      if (after > BigInt(row.reserve_raw) || after > caps.maxSupplyRaw) {
        await client.query('ROLLBACK');
        return 'exceeds';
      }
      await client.query(
        `INSERT INTO mint_reservations (operation_id, asset_id, amount_raw)
         VALUES ($1,$2,$3) ON CONFLICT (operation_id) DO NOTHING`,
        [operationId, assetId, amountRaw.toString()],
      );
      await client.query('COMMIT');
      return 'reserved';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseMintReservation(operationId: string): Promise<void> {
    await this.pool.query(`DELETE FROM mint_reservations WHERE operation_id = $1`, [operationId]);
  }

  async sumPendingBridgeMints(assetId: string): Promise<bigint> {
    const res = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
        WHERE asset_id = $1
          AND kind = 'wrap'
          AND status IN ('pending', 'processing')
          AND payout_ref COLLATE "C" ~ '[A-Za-z0-9]'`,
      [assetId],
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  async sumPendingBridgeUnwraps(assetId: string): Promise<bigint> {
    const res = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
        WHERE asset_id = $1 AND kind = 'unwrap'
          AND status IN ('pending', 'processing')`,
      [assetId],
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  async sumPaidBridgeUnwraps(assetId: string): Promise<bigint> {
    const res = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
        WHERE asset_id = $1
          AND kind = 'unwrap'
          AND status <> 'completed'
          AND status <> 'refunded'
          AND payout_ref COLLATE "C" ~ '[A-Za-z0-9]'`,
      [assetId],
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  async sumBridgeUnwraps(assetId: string): Promise<bigint> {
    const res = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
        WHERE asset_id = $1 AND kind = 'unwrap' AND status <> 'refunded'`,
      [assetId],
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  async sumAdmittedBridgeMints(assetId: string): Promise<bigint> {
    const res = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
        WHERE asset_id = $1
          AND kind = 'wrap'
          AND status <> 'completed'
          AND status <> 'refunded'
          AND (payout_ref IS NULL OR payout_ref COLLATE "C" !~ '[A-Za-z0-9]')`,
      [assetId],
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  async sumCapReservingBridgeMints(assetId: string): Promise<bigint> {
    const res = await this.pool.query<{ total: string }>(
      `SELECT COALESCE(SUM(l1_amount_raw), 0) AS total FROM operations
        WHERE asset_id = $1
          AND kind = 'wrap'
          AND status <> 'completed'
          AND status <> 'refunded'`,
      [assetId],
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  async countRedeemRefsAtZero(): Promise<number> {
    const res = await this.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM operations
        WHERE kind = 'redeem' AND log_index = 0 AND status <> 'completed'`,
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  /**
   * Complete the operation and apply its ledger effect under one row lock.
   * `completed` is terminal, so a replayed settlement is a no-op instead of a
   * second supply/balance write.
   */
  async settleOperation(op: Operation, effect: SettleEffect, expectedClaim?: number): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ status: OperationStatus; attempts: number }>(
        `SELECT status, attempts FROM operations WHERE id = $1 FOR UPDATE`, [op.id],
      );
      const row = current.rows[0];
      if (!row) throw new Error(`unknown operation: ${op.id}`);
      if (row.status === 'completed' || (expectedClaim !== undefined &&
          (row.status !== 'processing' || row.attempts !== expectedClaim))) {
        await client.query('ROLLBACK');
        return false;
      }
      const amount = effect.amountRaw.toString();
      if (effect.kind === 'mint') {
        // The CHECK (supply_raw <= reserve_raw) rejects an over-issue here too.
        const updated = await client.query(
          `UPDATE reserves
              SET supply_raw = supply_raw + $2, updated_at = now()
            WHERE asset_id = $1`,
          [op.assetId, amount],
        );
        if (updated.rowCount !== 1) throw new Error(`no reserve credited for ${op.assetId}`);
        await client.query(
          `INSERT INTO holder_balances (asset_id, account, available_raw, pending_raw, updated_at)
           VALUES ($1,$2,$3,0,now())
           ON CONFLICT (asset_id, account) DO UPDATE SET
             available_raw = holder_balances.available_raw + EXCLUDED.available_raw,
             updated_at = now()`,
          [op.assetId, op.account, amount],
        );
        // Consume the capacity reservation with the supply write.
        await client.query(`DELETE FROM mint_reservations WHERE operation_id = $1`, [op.id]);
      } else if (effect.kind === 'wrap') {
        // ERC-20 supply grows; the holder was paid on Ethereum, so there is no
        // L1 holder-balance credit.
        const updated = await client.query(
          `UPDATE reserves
              SET supply_raw = supply_raw + $2, updated_at = now()
            WHERE asset_id = $1`,
          [op.assetId, amount],
        );
        if (updated.rowCount !== 1) throw new Error(`no reserve credited for ${op.assetId}`);
        await client.query(`DELETE FROM mint_reservations WHERE operation_id = $1`, [op.id]);
      } else if (effect.kind === 'big_buy') {
        // Direct fiat sale of native BIG from the issuer's L1 float: the L1
        // payment is the whole movement; no reserve/supply balance changes.
      } else if (effect.kind === 'unwrap') {
        // Retire supply and reserve without touching a (never debited) holder.
        const updated = await client.query(
          `UPDATE reserves
              SET supply_raw = GREATEST(supply_raw - $2, 0),
                  reserve_raw = GREATEST(reserve_raw - $2, 0),
                  updated_at = now()
            WHERE asset_id = $1`,
          [op.assetId, amount],
        );
        if (updated.rowCount !== 1) throw new Error(`no reserve credited for ${op.assetId}`);
      } else if (effect.kind === 'release') {
        const updated = await client.query(
          `UPDATE reserves
              SET supply_raw = GREATEST(supply_raw - $2, 0),
                  reserve_raw = GREATEST(reserve_raw - $2, 0),
                  updated_at = now()
            WHERE asset_id = $1`,
          [op.assetId, amount],
        );
        if (updated.rowCount !== 1) throw new Error(`no reserve credited for ${op.assetId}`);
        await client.query(
          `UPDATE holder_balances
              SET pending_raw = GREATEST(pending_raw - $3, 0), updated_at = now()
            WHERE asset_id = $1 AND account = $2`,
          [op.assetId, op.account, amount],
        );
      } else {
        await client.query(
          `UPDATE holder_balances
              SET pending_raw = GREATEST(pending_raw - $3, 0), updated_at = now()
            WHERE asset_id = $1 AND account = $2`,
          [op.assetId, op.account, amount],
        );
      }
      await client.query(
        `UPDATE operations
            SET status = 'completed', payout_ref = $2, error = NULL, updated_at = $3
          WHERE id = $1`,
        [op.id, op.payoutRef ?? null, op.updatedAt],
      );
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

function clamp(limit: number): number {
  return Math.max(1, Math.min(1000, Math.trunc(limit)));
}

/** `chain:txHash:logIndex` — split on the last colon so a hash cannot confuse it. */
export function splitChainKey(key: string): [string, string, number] {
  const last = key.lastIndexOf(':');
  const middle = key.lastIndexOf(':', last - 1);
  if (middle <= 0 || last <= middle) throw new Error(`malformed chain key: ${key}`);
  const logIndex = Number(key.slice(last + 1));
  if (!Number.isInteger(logIndex)) throw new Error(`malformed chain key log index: ${key}`);
  return [key.slice(0, middle), key.slice(middle + 1, last), logIndex];
}
