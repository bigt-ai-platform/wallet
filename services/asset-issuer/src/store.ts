/**
 * Storage seam. The service is pure domain + this interface; production binds a
 * Postgres implementation, tests bind the in-memory one. Keeping the interface
 * small is deliberate — every method is something the state machine needs, and
 * nothing lets a caller bypass an invariant by writing balances directly.
 */

import type {
  AttestationRecord, Operation, OperationKind, OperationStatus, ReserveEntry,
} from './domain.js';
import { chainKey, isEvmTransactionHash, isExternalPayoutKind } from './domain.js';
import type {
  BankDepositRecord, BigSaleRecord, DepositIntentRecord, PaymentEventRecord, PaymentIntentRecord,
} from './payments/types.js';
import { guardBigSaleStatus } from './payments/types.js';

export interface HolderBalance {
  assetId: string;
  account: string;
  /** Available to transfer, smallest units. */
  availableRaw: bigint;
  /** Held by an in-flight operation, smallest units. */
  pendingRaw: bigint;
}

/**
 * A per-user EVM deposit address (Binance-style). `address` is stored
 * lower-case; presentation (EIP-55) happens at the HTTP boundary.
 */
export interface DepositAddressRecord {
  assetId: string;
  /** The L1 (base58) account credited when this address receives funds. */
  account: string;
  address: string;
  /** BIP32 non-hardened index, unique per asset. */
  addressIndex: number;
  chain: string;
  createdAt: string;
}

/** Extra filters for the deposit-history query. */
export interface DepositListFilter {
  /** Restrict to operations observed on one rail (`ethereum`, `bank:usd`, …). */
  chain?: string;
}

/** One signed redemption intent, stored before the balance is debited. */
export interface RedeemIntentRecord {
  assetId: string;
  account: string;
  nonce: string;
  intentHash: string;
  destination: string;
  amountRaw: string;
  expiry: number;
  operationId: string;
  createdAt: string;
}

/** Atomic result of reserving a redemption: the nonce, the operation and the debit. */
export type RedeemRequestResult =
  | { ok: true; debited: boolean }
  | { ok: false; reason: 'replay' | 'exceeds-cap' };

/** Cumulative mint capacity checked with the admission, inside one transaction. */
export interface BridgeAdmission {
  /** The contract's current `totalSupply`, read just before the request. */
  onChainRaw: bigint;
  /** Effective admission cap: `min(asset.maxSupplyRaw, contract.cap())`. */
  maxSupplyRaw: bigint;
}

/** `reserved` enqueued the debit; `insufficient` left the balance untouched. */
export type TransferReserveResult = 'reserved' | 'insufficient' | 'replay';

/**
 * Progress inside one block window. The cursor stays at `windowFrom` until the
 * whole window completes, so a budget stop must remember the next batch:
 * otherwise the next pass restarts at the first address and can never reach the
 * batches that did not fit.
 */
export interface ScanProgress {
  /** Inclusive block range this position belongs to. */
  windowFrom: number;
  windowTo: number;
  /** Zero-based (asset, address-batch) unit to scan next. */
  nextBatch: number;
  /**
   * Fingerprint of the ordered watch plan (assets, contracts, addresses, batch
   * size) that produced `nextBatch`.
   */
  planFingerprint?: string;
  /**
   * Serialized watch plan for this open window. While the window is open the
   * scanner uses this exact plan, so allocating a new deposit address does not
   * shift batch indexes or reset unrelated progress. Cleared with the progress.
   */
  plan?: string;
}

/** Which kinds a worker may claim, and the timestamp written on the claim. */
export interface ClaimOptions {
  kinds?: OperationKind[];
  /** Claim time; defaults to the store clock. Staleness is measured from it. */
  now?: string;
  /**
   * Also claim rows that already carry a payout reference, whatever their kind.
   * Such a row needs **settlement only** (the signer already ran), so it must be
   * picked up even when signing for that kind is disabled.
   */
  includeRecordedPayouts?: boolean;
  /**
   * Skip unpaid chain-observed deposits (`deposit` and `unwrap`) in the claim.
   * Used while the scanner is down: their receipt cannot be verified with the
   * same RPC, and leaving them queued stops them from occupying every batch
   * and starving settlement of already-paid rows.
   */
  deferDeposits?: boolean;
}

/** Outcome of reclaiming operations a dead worker left in `processing`. */
export interface StaleClaimRecovery {
  /** Returned to `pending`: no signer had run, so a retry is safe. */
  released: number;
  /** Marked `failed`: an outcome is ambiguous and needs reconciliation. */
  flagged: number;
}

/**
 * A payout reference is evidence only when it carries at least one ASCII
 * alphanumeric character. PostgreSQL's `btrim()` strips **spaces only**, so a
 * tab-or-newline reference survives `btrim(x) = ''` while JavaScript's `trim()`
 * empties it — the two layers then disagreed about whether a row was paid.
 * `[[:alnum:]]` is locale-sensitive (`'é'` matches it under `en_US.utf8`), so
 * the SQL twin pins the `C` collation and the ASCII ranges explicitly:
 * `payout_ref COLLATE "C" ~ '[A-Za-z0-9]'`. Both sides then agree on every
 * reference, including non-ASCII ones.
 */
export function hasRecordedPayout(op: { payoutRef?: string }): boolean {
  return !!op.payoutRef && /[A-Za-z0-9]/.test(op.payoutRef);
}

/**
 * A payout reference that can actually settle this operation. External
 * (Ethereum) releases and distributor transfers additionally require a real
 * `0x…` transaction hash: `'0x'` and `'pending'` carry an ASCII alphanumeric
 * but identify no transaction and must never retire supply.
 */
export function hasUsablePayout(op: { kind: OperationKind; payoutRef?: string }): boolean {
  if (!hasRecordedPayout(op)) return false;
  return !isExternalPayoutKind(op.kind) || isEvmTransactionHash(op.payoutRef);
}

/** A non-blank external reference with the wrong Ethereum hash shape. */
export function isMalformedExternalPayout(op: { kind: OperationKind; payoutRef?: string }): boolean {
  return isExternalPayoutKind(op.kind)
    && hasRecordedPayout(op)
    && !isEvmTransactionHash(op.payoutRef);
}

/**
 * True only when a signer may have run **without reporting** a reference. A
 * usable payout is *not* ambiguous: the hash proves the signer already ran, so
 * the executor resumes at settlement and never signs again. Any unusable
 * reference (blank, punctuation-only, or a malformed Ethereum hash) is
 * ambiguous: it must be reconciled, never reopened as signable work.
 */
export function isAmbiguousClaim(op: Operation): boolean {
  if (hasUsablePayout(op)) return false;
  if (op.payoutRef !== undefined) return true;
  return !!op.payoutAttemptedAt || op.issuanceRef === 'attempted';
}

/** Per-asset caps applied when mint capacity is reserved. */
export interface MintCaps {
  maxSupplyRaw: bigint;
  maxMintRaw: bigint;
}

/** `exceeds` means the reservation would breach the reserve or a cap. */
export type MintReserveResult = 'reserved' | 'exceeds' | 'claim-lost';

/** Increment applied when a finalized deposit is observed. */
export interface ReserveDelta {
  assetId: string;
  reserveDeltaRaw: bigint;
  dustDeltaRaw: bigint;
}

/**
 * Ledger effect applied together with an operation's completion. Each kind is
 * the *only* write a worker may make for a settlement, so a crash between two
 * separate `putReserve`/`putHolderBalance` calls can no longer half-apply.
 */
export type SettleEffect =
  | { kind: 'mint'; amountRaw: bigint }
  | { kind: 'release'; amountRaw: bigint }
  | { kind: 'transfer'; amountRaw: bigint }
  /**
   * Bridge directions must move supply without touching the holder's L1
   * balance: a wrap pays the user on Ethereum, not with native BIG, and an
   * unwrap never debited the L1 side in the first place.
   */
  | { kind: 'wrap'; amountRaw: bigint }
  | { kind: 'unwrap'; amountRaw: bigint }
  /** Direct fiat purchase of native BIG: the L1 transfer is the whole effect. */
  | { kind: 'big_buy'; amountRaw: bigint };

export type ClaimUpdate = Pick<Operation, 'id' | 'attempts' | 'status' | 'error' | 'issuanceRef' | 'payoutAttemptedAt' | 'updatedAt'>;

export interface Store {
  saveOperation(op: Operation): Promise<void>;
  getOperation(id: string): Promise<Operation | undefined>;
  findOperationByKey(key: string): Promise<Operation | undefined>;
  findOperationByClientKey(key: string): Promise<Operation | undefined>;
  listOperations(account: string, limit: number): Promise<Operation[]>;
  /**
   * Deposit-page/bridge history: `deposit`, `wrap` and `unwrap` operations,
   * optionally one asset. A wrap is included so the bridge screen can show the
   * L1 funding and its EVM mint; excluding it hid every wrap from the user.
   */
  listDeposits(
    account: string,
    assetId: string | undefined,
    limit: number,
    filter?: DepositListFilter,
  ): Promise<Operation[]>;
  /**
   * Atomically move up to `limit` pending operations to `processing` and
   * return them. This is the executor's claim: two workers must never see the
   * same row (Postgres: `FOR UPDATE SKIP LOCKED`). `kinds` limits the claim to
   * work this deployment can actually execute — claiming a mint with signing
   * disabled would fail it instead of leaving it queued.
   */
  claimPending(limit: number, options?: ClaimOptions): Promise<Operation[]>;
  /**
   * Rename/extend the lease on a claim: true only when `attempts` still matches
   * and the row is `processing`. Every claim increments `attempts`, so this is
   * the ownership token — a worker that lost its claim (recovered by another
   * worker) can no longer renew, and must abort before any signer call.
   */
  renewClaim(operationId: string, attempts: number): Promise<boolean>;
  /** Update signer markers/status only if this processing generation still owns the row. */
  saveClaim(op: ClaimUpdate): Promise<boolean>;
  recordPayout(id: string, attempt: number, txHash: string): Promise<boolean>;
  unresolvedFailures(): Promise<number>;
  /**
   * Recover claims abandoned by a dead worker. A row still `processing` after
   * the stale window is returned to `pending` when no signer had started, and
   * marked `failed` when a payout/issuance was attempted (its outcome is
   * ambiguous, so it must be reconciled before a retry).
   */
  recoverStaleClaims(olderThanIso: string, now: string): Promise<StaleClaimRecovery>;
  /**
   * Atomically move a `failed` operation back to `pending`. The write is
   * conditional on the row still being `failed` **and** (unless
   * `allowAmbiguous`) not ambiguous, so a concurrent requeue or claim cannot be
   * clobbered by a stale snapshot. Generation, payout and issuance references
   * are preserved: a retry must never look like a fresh claim.
   */
  requeueOperation(id: string, now: string, allowAmbiguous: boolean): Promise<Operation | undefined>;
  /**
   * Terminal refund of an **unclaimed** operation whose external leg was
   * returned off-chain (the documented out-of-range unwrap path). It refuses a
   * row that is `processing`, has any payout reference, or has a signer attempt:
   * those need chain reconciliation first. A refunded row is never claimable and
   * is excluded from bridge custody sums, so a later limit change cannot pay a
   * second leg.
   */
  refundOperation(id: string, now: string): Promise<Operation | undefined>;
  /** Executor scan: oldest pending operations first, across all accounts. */
  listOperationsByStatus(status: OperationStatus, limit: number): Promise<Operation[]>;
  getReserve(assetId: string): Promise<ReserveEntry | undefined>;
  putReserve(entry: ReserveEntry): Promise<void>;
  listReserves(): Promise<ReserveEntry[]>;
  getHolderBalance(assetId: string, account: string): Promise<HolderBalance | undefined>;
  putHolderBalance(balance: HolderBalance): Promise<void>;
  latestAttestation(assetId: string): Promise<AttestationRecord | undefined>;
  putAttestation(record: AttestationRecord): Promise<void>;
  /** False when the account, address or index is already taken (allocation race). */
  putDepositAddress(record: DepositAddressRecord): Promise<boolean>;
  getDepositAddress(assetId: string, account: string): Promise<DepositAddressRecord | undefined>;
  findAccountByDepositAddress(assetId: string, address: string): Promise<string | undefined>;
  listDepositAddresses(assetId: string): Promise<DepositAddressRecord[]>;
  /**
   * MAX(address_index) + 1 across **all** assets; 0 when none exist.
   * Global (not per asset) so two assets cannot hand the same address to
   * different accounts — the sweeper would then reuse a nonce.
   */
  nextDepositIndex(): Promise<number>;
  /** False when the nonce or intent hash was already used (replay). */
  putRedeemIntent(record: RedeemIntentRecord): Promise<boolean>;
  /**
   * Persisted scan cursor (last fully processed block) per chain, `undefined`
   * when the chain has never been scanned. Without it every pass re-reads the
   * same window and never reaches new deposits.
   */
  getScanCursor(chain: string): Promise<number | undefined>;
  putScanCursor(chain: string, block: number): Promise<void>;
  /**
   * Position inside the window that has not completed yet. It is keyed by the
   * window's block range, so progress from a different/finished window is never
   * applied to unrelated blocks.
   */
  getScanProgress(chain: string): Promise<ScanProgress | undefined>;
  putScanProgress(chain: string, progress: ScanProgress): Promise<void>;
  clearScanProgress(chain: string): Promise<void>;
  /**
   * Credit the reserve and record the observed deposit in **one** write.
   * False when the chain reference was already recorded, so a crash between
   * the two old writes cannot inflate the reserve on the next pass.
   */
  creditDeposit(delta: ReserveDelta, op: Operation): Promise<boolean>;
  /**
   * Return the open bank reference for `(asset, account)`, creating one when
   * there is none. The caller owns reference generation; the store enforces the
   * one-open-reference rule.
   */
  createDepositIntent(record: DepositIntentRecord): Promise<DepositIntentRecord>;
  getDepositIntent(reference: string): Promise<DepositIntentRecord | undefined>;
  markDepositIntentUsed(reference: string): Promise<void>;
  /** Store an unmatched/rejected bank line without crediting the reserve. */
  putBankDeposit(record: BankDepositRecord): Promise<boolean>;
  getBankDeposit(assetId: string, bankTxId: string): Promise<BankDepositRecord | undefined>;
  /**
   * Credit the bank reserve, insert the `bank_deposits` row and create the
   * pending deposit operation in one write. A duplicate `(asset, bankTxId)` is
   * a no-op so a re-import cannot mint twice.
   */
  creditBankDeposit(
    record: BankDepositRecord,
    op: Operation,
    delta: ReserveDelta,
  ): Promise<'credited' | 'duplicate'>;
  /** Create a payment intent; a duplicate client key returns the existing row. */
  createPaymentIntent(record: PaymentIntentRecord): Promise<{ record: PaymentIntentRecord; created: boolean }>;
  getPaymentIntent(id: string): Promise<PaymentIntentRecord | undefined>;
  findPaymentIntentByProvider(
    provider: PaymentIntentRecord['provider'],
    providerIntentId: string,
  ): Promise<PaymentIntentRecord | undefined>;
  savePaymentIntent(record: PaymentIntentRecord): Promise<void>;
  /** True when the provider event was inserted; false on a replay. */
  recordPaymentEvent(event: PaymentEventRecord): Promise<boolean>;
  getPaymentEvent(
    provider: PaymentEventRecord['provider'],
    providerEventId: string,
  ): Promise<PaymentEventRecord | undefined>;
  markPaymentEventProcessed(
    provider: PaymentEventRecord['provider'],
    providerEventId: string,
    error?: string,
  ): Promise<void>;
  /**
   * Mark a captured payment succeeded, credit the reserve and create the pending
   * deposit operation atomically. A replayed webhook is a no-op.
   */
  creditPaymentDeposit(
    record: PaymentIntentRecord,
    op: Operation,
    delta: ReserveDelta,
  ): Promise<'credited' | 'duplicate'>;
  /** Create a direct BIG sale record; a duplicate client key returns the existing row. */
  createBigSale(record: BigSaleRecord): Promise<{ record: BigSaleRecord; created: boolean }>;
  getBigSale(id: string): Promise<BigSaleRecord | undefined>;
  findBigSaleByProvider(
    provider: BigSaleRecord['provider'],
    providerIntentId: string,
  ): Promise<BigSaleRecord | undefined>;
  findBigSaleByOperation(operationId: string): Promise<BigSaleRecord | undefined>;
  listBigSales(account: string, limit: number): Promise<BigSaleRecord[]>;
  saveBigSale(record: BigSaleRecord): Promise<void>;
  /**
   * Mark a captured direct sale paid and create its pending `big_buy` payout
   * operation atomically. A replay (or a risk-refunded row) is a no-op.
   */
  completeBigSale(
    record: BigSaleRecord,
    op: Operation,
  ): Promise<'credited' | 'duplicate'>;
  /**
   * Atomically reserve the intent (nonce + hash + L1 funding ref), create the
   * pending operation and debit the holder's available balance when it covers
   * the amount. The debit is bookkeeping only: the L1 funding transfer is what
   * authorizes the release, so a holder who acquired the token on-market is
   * still redeemable.
   *
   * `options.reserveDeltaRaw` credits the reserve in the same transaction. A
   * wrap is backed by L1 value that has already been observed, so the credit
   * must commit with the intent — otherwise a crash could leave a stored intent
   * whose reserve never counted it, or a credited reserve with no operation.
   *
   * `options.admission` makes the cumulative ERC-20 mint cap part of that same
   * write: every admitted-but-unminted wrap is counted and the check is
   * serialized per asset, so two requests cannot both pass a cap that only
   * fits one. Without it the second wrap is admitted, the users' L1 BIG is in
   * custody, and the mint reverts at execution.
   */
  putRedeemRequest(
    record: RedeemIntentRecord,
    op: Operation,
    debitRaw: bigint,
    options?: { reserveDeltaRaw?: bigint; admission?: BridgeAdmission },
  ): Promise<RedeemRequestResult>;
  /**
   * Move `debitRaw` from available to pending **and** enqueue the transfer in
   * one write. Debiting before enqueueing (two calls) can strand a holder's
   * balance when the second write fails, and enqueueing first lets a worker pay
   * a transfer the holder could not fund.
   */
  putTransfer(op: Operation, debitRaw: bigint): Promise<TransferReserveResult>;
  /**
   * Reserve mint headroom **before** the L1 signer runs. Concurrent operations
   * read the same `supply_raw`, so an execution-time read alone lets two mints
   * pass the check and over-issue; the reservation is serialized and counted
   * (with other reservations) against the reserve and the asset caps.
   */
  reserveMint(operationId: string, assetId: string, amountRaw: bigint, caps: MintCaps, expectedClaim?: number): Promise<MintReserveResult>;
  /** Release a reservation after a signer failure (or an explicit cancel). */
  releaseMintReservation(operationId: string): Promise<void>;
  /**
   * Sum of unsettled `wrap` mints that already carry a payout reference. The
   * ERC-20 `totalSupply` includes a mint as soon as it is mined, while the
   * ledger `supplyRaw` moves only at settlement: the bridge invariant must
   * allow this in-flight amount instead of reporting a permanent breach.
   *
   * Only `pending`/`processing` rows count: a `failed` row is not healthy
   * in-flight work. If a failed mint actually landed, the unallowed on-chain
   * increase must surface as an invariant breach instead of being masked.
   */
  sumPendingBridgeMints(assetId: string): Promise<bigint>;
  /**
   * Sum of unsettled `unwrap` rows. The ERC-20 has already moved into custody
   * (so `erc20Custody` counts it) while the ledger `supplyRaw` is only retired
   * at settlement: until then `totalSupply` is below `supply + custody` by
   * exactly this amount, which is a normal in-flight state, not a breach.
   * Only `pending`/`processing` rows count (see `sumPendingBridgeMints`).
   */
  sumPendingBridgeUnwraps(assetId: string): Promise<bigint>;
  /**
   * Sum of **all** recorded `unwrap` deposits (settled or not), excluding a
   * `refunded` row whose ERC-20 was returned off-chain. The ERC-20 has no burn
   * and stays in the per-user address after the L1 payout, so this is the
   * unwrap-backed custody in `totalSupply === ledger supply + custody`.
   *
   * Deliberately not a `balanceOf` scan: a wrap mint to a per-user address is
   * ledger supply, and counting that address's balance as custody would hide a
   * minter over-mint permanently.
   */
  sumBridgeUnwraps(assetId: string): Promise<bigint>;
  /**
   * Sum of unsettled `unwrap` rows whose L1 payout has already been broadcast
   * (a usable `payout_ref`). The payout spends the custody UTXO immediately, so
   * the L1 balance falls before the ledger reserve does: the custody-cover
   * check must exclude this amount or every normal unwrap looks insolvent.
   */
  sumPaidBridgeUnwraps(assetId: string): Promise<bigint>;
  /**
   * Sum of admitted `wrap` rows whose ERC-20 mint has **not** run yet. The
   * contract cap is cumulative minted supply, so this is the part of the
   * admitted work that still has to fit under it.
   *
   * Informational only: the authoritative cap reservation is
   * `sumCapReservingBridgeMints`, which also counts a `failed` wrap that
   * carries a payout reference (its mint either landed, and then counting it
   * again is merely conservative, or reverted and must be re-minted).
   */
  sumAdmittedBridgeMints(assetId: string): Promise<bigint>;
  /**
   * Sum of **every** unsettled `wrap` whose mint may still land (any status
   * except `completed`/`refunded`). This is the amount that must fit under the
   * cumulative contract cap, and the one number used by `/bridge/status`
   * headroom, the `/redeem-intents` pre-check and the in-transaction admission
   * — so the headroom a wallet preflights can never be smaller than what
   * admission accepts.
   *
   * Includes a `failed` wrap with a recorded payout: a reverted or mismatched
   * mint is retried, so its capacity cannot be handed to a newer wrap. A
   * `completed` wrap is already in `totalSupply` and a `refunded` row (unwraps
   * only today) will never mint.
   *
   * Deliberately **not** `sumPendingBridgeMints`: the supply invariant must not
   * treat a `failed` row as healthy in-flight work, or an unexpected on-chain
   * mint would be masked.
   */
  sumCapReservingBridgeMints(assetId: string): Promise<bigint>;
  /**
   * Unsettled redeem rows stored at output index 0. The schema cannot recover a
   * historical output index; these must be audited before their release, and
   * `/health` surfaces the count.
   */
  countRedeemRefsAtZero(): Promise<number>;
  /**
   * Complete an operation and apply its ledger effect atomically. Returns
   * false when the operation was already completed (a retry is a no-op).
   */
  settleOperation(op: Operation, effect: SettleEffect, expectedClaim?: number): Promise<boolean>;
}

/** In-memory store: the test double, and the reference for the SQL schema. */
export class MemoryStore implements Store {
  private readonly operations = new Map<string, Operation>();
  private readonly payoutReceipts = new Map<string, Set<string>>();
  private readonly byKey = new Map<string, string>();
  private readonly reserves = new Map<string, ReserveEntry>();
  private readonly balances = new Map<string, HolderBalance>();
  private readonly attestations = new Map<string, AttestationRecord>();
  private readonly depositAddresses = new Map<string, DepositAddressRecord>();
  private readonly depositByAddress = new Map<string, string>();
  private readonly redeemIntents = new Map<string, RedeemIntentRecord>();
  private readonly scanCursors = new Map<string, number>();
  private readonly scanProgress = new Map<string, ScanProgress>();
  private readonly mintReservations = new Map<string, { assetId: string; amountRaw: bigint }>();
  private readonly depositIntents = new Map<string, DepositIntentRecord>();
  private readonly bankDeposits = new Map<string, BankDepositRecord>();
  private readonly paymentIntents = new Map<string, PaymentIntentRecord>();
  private readonly paymentByProvider = new Map<string, string>();
  private readonly paymentByClientKey = new Map<string, string>();
  private readonly paymentEvents = new Map<string, PaymentEventRecord>();
  private readonly bigSales = new Map<string, BigSaleRecord>();

  async saveOperation(op: Operation): Promise<void> {
    this.operations.set(op.id, { ...op });
    if (op.ref) this.byKey.set(`chain:${chainKey(op.ref)}`, op.id);
    if (op.idempotencyKey) this.byKey.set(`idem:${op.idempotencyKey}`, op.id);
  }

  async getOperation(id: string): Promise<Operation | undefined> {
    const op = this.operations.get(id);
    return op ? { ...op } : undefined;
  }

  async findOperationByKey(key: string): Promise<Operation | undefined> {
    const id = this.byKey.get(`chain:${key}`);
    return id ? this.getOperation(id) : undefined;
  }

  async findOperationByClientKey(key: string): Promise<Operation | undefined> {
    const id = this.byKey.get(`idem:${key}`);
    return id ? this.getOperation(id) : undefined;
  }

  async listOperations(account: string, limit: number): Promise<Operation[]> {
    return [...this.operations.values()]
      .filter((op) => op.account === account)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(0, limit))
      .map((op) => ({ ...op }));
  }

  async listDeposits(
    account: string,
    assetId: string | undefined,
    limit: number,
    filter?: DepositListFilter,
  ): Promise<Operation[]> {
    const wanted = assetId?.toLowerCase();
    const wantedChain = filter?.chain?.trim().toLowerCase();
    return [...this.operations.values()]
      .filter((op) => op.account === account
        && (op.kind === 'deposit' || op.kind === 'wrap' || op.kind === 'unwrap')
        && (!wanted || op.assetId.toLowerCase() === wanted)
        && (!wantedChain || op.ref?.chain?.toLowerCase() === wantedChain))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(0, limit))
      .map((op) => ({ ...op }));
  }

  async claimPending(limit: number, options: ClaimOptions = {}): Promise<Operation[]> {
    const allow = options.kinds ? new Set(options.kinds) : undefined;
    const claimedAt = options.now ?? new Date().toISOString();
    const claimed = [...this.operations.values()]
      .filter((op) => op.status === 'pending' && (
        !allow || allow.has(op.kind) || (options.includeRecordedPayouts && hasRecordedPayout(op))
      ))
      .filter((op) => !options.deferDeposits
        || (op.kind !== 'deposit' && op.kind !== 'unwrap')
        || hasRecordedPayout(op))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, Math.max(0, limit))
      .map((op) => ({
        ...op,
        status: 'processing' as const,
        attempts: op.attempts + 1,
        // The claim time is the clock staleness is measured from.
        updatedAt: claimedAt,
      }));
    for (const op of claimed) this.operations.set(op.id, op);
    return claimed.map((op) => ({ ...op }));
  }

  async recoverStaleClaims(olderThanIso: string, now: string): Promise<StaleClaimRecovery> {
    const result: StaleClaimRecovery = { released: 0, flagged: 0 };
    for (const op of [...this.operations.values()]) {
      if (op.status !== 'processing' || op.updatedAt >= olderThanIso) continue;
      if (isAmbiguousClaim(op)) {
        this.operations.set(op.id, {
          ...op,
          status: 'failed',
          error: 'worker stopped after the signer was started; reconcile before requeue',
          updatedAt: now,
        });
        result.flagged += 1;
      } else {
        this.operations.set(op.id, { ...op, status: 'pending', error: undefined, updatedAt: now });
        result.released += 1;
      }
    }
    return result;
  }

  async renewClaim(operationId: string, attempts: number): Promise<boolean> {
    const op = this.operations.get(operationId);
    if (!op || op.status !== 'processing' || op.attempts !== attempts) return false;
    this.operations.set(operationId, { ...op, updatedAt: new Date().toISOString() });
    return true;
  }

  async requeueOperation(id: string, now: string, allowAmbiguous: boolean): Promise<Operation | undefined> {
    const op = this.operations.get(id);
    if (!op || op.status !== 'failed') return undefined;
    if (!allowAmbiguous && isAmbiguousClaim(op)) return undefined;
    const next: Operation = { ...op, status: 'pending', error: undefined, updatedAt: now };
    this.operations.set(id, next);
    return { ...next };
  }

  async refundOperation(id: string, now: string): Promise<Operation | undefined> {
    const op = this.operations.get(id);
    if (!op) return undefined;
    // Only an unclaimed row with no signer evidence may be refunded. A
    // `processing` row is owned by a worker; a payout reference or a signer
    // attempt means a chain leg may already exist and must be reconciled first.
    if (op.status !== 'pending' && op.status !== 'failed') return undefined;
    if (op.payoutRef !== undefined || op.payoutAttemptedAt) return undefined;
    const next: Operation = {
      ...op,
      status: 'refunded',
      error: 'external leg returned off-chain; this row must never be paid',
      updatedAt: now,
    };
    this.operations.set(id, next);
    return { ...next };
  }

  async saveClaim(op: ClaimUpdate): Promise<boolean> {
    const current = this.operations.get(op.id);
    if (current?.status !== 'processing' || current.attempts !== op.attempts) return false;
    this.operations.set(op.id, { ...current, status: op.status, error: op.error, updatedAt: op.updatedAt,
      issuanceRef: op.issuanceRef, payoutAttemptedAt: op.payoutAttemptedAt });
    return true;
  }

  async recordPayout(id: string, attempt: number, txHash: string): Promise<boolean> {
    const op = this.operations.get(id);
    // The same rule the claims and recovery use: a reference without an ASCII
    // alphanumeric character is not evidence. Reject it *before* journalling or
    // settling, so an unusable signer response can never complete a payout.
    if (!op || !hasRecordedPayout({ payoutRef: txHash })) throw new Error('invalid payout receipt');
    const receipts = this.payoutReceipts.get(id) ?? new Set<string>();
    receipts.add(txHash);
    this.payoutReceipts.set(id, receipts);
    // A reference without an alphanumeric character is not evidence and may be
    // replaced; a usable one is immutable unless the same hash is reported.
    const existing = hasRecordedPayout(op) ? (op.payoutRef ?? '').trim() : '';
    if (op.attempts !== attempt || (existing && existing !== txHash)) return false;
    this.operations.set(id, { ...op, payoutRef: txHash });
    return op.status === 'processing';
  }

  async unresolvedFailures(): Promise<number> {
    return [...this.operations.values()].filter(op => op.status === 'failed' ||
      [...(this.payoutReceipts.get(op.id) ?? [])].some(hash => hash !== op.payoutRef)).length;
  }

  async getReserve(assetId: string): Promise<ReserveEntry | undefined> {
    const entry = this.reserves.get(assetId);
    return entry ? { ...entry } : undefined;
  }

  async putReserve(entry: ReserveEntry): Promise<void> {
    this.reserves.set(entry.assetId, { ...entry });
  }

  async listReserves(): Promise<ReserveEntry[]> {
    return [...this.reserves.values()].map((entry) => ({ ...entry }));
  }

  async getHolderBalance(assetId: string, account: string): Promise<HolderBalance | undefined> {
    const key = `${assetId}:${account}`;
    const entry = this.balances.get(key);
    return entry ? { ...entry } : undefined;
  }

  async putHolderBalance(balance: HolderBalance): Promise<void> {
    this.balances.set(`${balance.assetId}:${balance.account}`, { ...balance });
  }

  async listOperationsByStatus(status: OperationStatus, limit: number): Promise<Operation[]> {
    return [...this.operations.values()]
      .filter((op) => op.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, Math.max(0, limit))
      .map((op) => ({ ...op }));
  }

  async latestAttestation(assetId: string): Promise<AttestationRecord | undefined> {
    const entry = this.attestations.get(assetId);
    return entry ? { ...entry } : undefined;
  }

  async putAttestation(record: AttestationRecord): Promise<void> {
    this.attestations.set(record.assetId, { ...record });
  }

  async putDepositAddress(record: DepositAddressRecord): Promise<boolean> {
    const key = `${record.assetId}:${record.account}`;
    const addressKey = record.address.toLowerCase();
    const indexTaken = [...this.depositAddresses.values()]
      .some((entry) => entry.addressIndex === record.addressIndex);
    if (this.depositAddresses.has(key) || this.depositByAddress.has(addressKey) || indexTaken) {
      return false;
    }
    this.depositAddresses.set(key, { ...record });
    this.depositByAddress.set(addressKey, key);
    return true;
  }

  async getDepositAddress(assetId: string, account: string): Promise<DepositAddressRecord | undefined> {
    const entry = this.depositAddresses.get(`${assetId}:${account}`);
    return entry ? { ...entry } : undefined;
  }

  async findAccountByDepositAddress(assetId: string, address: string): Promise<string | undefined> {
    const key = this.depositByAddress.get(address.toLowerCase());
    const entry = key ? this.depositAddresses.get(key) : undefined;
    // Addresses are globally unique; still refuse a cross-asset lookup that
    // would attribute one asset's deposit to another asset's holder.
    return entry && entry.assetId === assetId ? entry.account : undefined;
  }

  async listDepositAddresses(assetId: string): Promise<DepositAddressRecord[]> {
    return [...this.depositAddresses.values()]
      .filter((entry) => entry.assetId === assetId)
      .sort((a, b) => a.addressIndex - b.addressIndex)
      .map((entry) => ({ ...entry }));
  }

  async nextDepositIndex(): Promise<number> {
    let max = -1;
    for (const entry of this.depositAddresses.values()) {
      if (entry.addressIndex > max) max = entry.addressIndex;
    }
    return max + 1;
  }

  async putRedeemIntent(record: RedeemIntentRecord): Promise<boolean> {
    const key = `${record.assetId}:${record.account}:${record.nonce}`;
    const hashTaken = [...this.redeemIntents.values()]
      .some((entry) => entry.intentHash === record.intentHash);
    if (this.redeemIntents.has(key) || hashTaken) return false;
    this.redeemIntents.set(key, { ...record });
    return true;
  }

  async getScanCursor(chain: string): Promise<number | undefined> {
    return this.scanCursors.get(chain);
  }

  async putScanCursor(chain: string, block: number): Promise<void> {
    this.scanCursors.set(chain, block);
  }

  async getScanProgress(chain: string): Promise<ScanProgress | undefined> {
    const progress = this.scanProgress.get(chain);
    return progress ? { ...progress } : undefined;
  }

  async putScanProgress(chain: string, progress: ScanProgress): Promise<void> {
    const existing = this.scanProgress.get(chain);
    const next: ScanProgress = { ...existing, ...progress };
    // A per-batch update omits the plan; keep the plan already stored for this
    // open window instead of clearing it.
    if (progress.plan === undefined && existing?.plan !== undefined) next.plan = existing.plan;
    if (progress.planFingerprint === undefined && existing?.planFingerprint !== undefined) {
      next.planFingerprint = existing.planFingerprint;
    }
    this.scanProgress.set(chain, next);
  }

  async clearScanProgress(chain: string): Promise<void> {
    this.scanProgress.delete(chain);
  }

  async creditDeposit(delta: ReserveDelta, op: Operation): Promise<boolean> {
    if (op.ref && this.byKey.has(`chain:${chainKey(op.ref)}`)) return false;
    if (this.operations.has(op.id)) return false;
    const current = this.reserves.get(delta.assetId) ?? {
      assetId: delta.assetId,
      reserveRaw: 0n,
      supplyRaw: 0n,
      dustRaw: 0n,
    };
    this.reserves.set(delta.assetId, {
      ...current,
      reserveRaw: current.reserveRaw + delta.reserveDeltaRaw,
      dustRaw: current.dustRaw + delta.dustDeltaRaw,
    });
    await this.saveOperation(op);
    return true;
  }

  async createDepositIntent(record: DepositIntentRecord): Promise<DepositIntentRecord> {
    for (const existing of this.depositIntents.values()) {
      if (existing.status === 'open'
        && existing.assetId === record.assetId
        && existing.account === record.account) {
        return { ...existing };
      }
    }
    this.depositIntents.set(record.reference, { ...record });
    return { ...record };
  }

  async getDepositIntent(reference: string): Promise<DepositIntentRecord | undefined> {
    const record = this.depositIntents.get(reference);
    return record ? { ...record } : undefined;
  }

  async markDepositIntentUsed(reference: string): Promise<void> {
    const record = this.depositIntents.get(reference);
    if (record) this.depositIntents.set(reference, { ...record, status: 'used' });
  }

  async putBankDeposit(record: BankDepositRecord): Promise<boolean> {
    const key = `${record.assetId}:${record.bankTxId}`;
    if (this.bankDeposits.has(key)) return false;
    this.bankDeposits.set(key, { ...record });
    return true;
  }

  async getBankDeposit(assetId: string, bankTxId: string): Promise<BankDepositRecord | undefined> {
    const record = this.bankDeposits.get(`${assetId}:${bankTxId}`);
    return record ? { ...record } : undefined;
  }

  async creditBankDeposit(
    record: BankDepositRecord,
    op: Operation,
    delta: ReserveDelta,
  ): Promise<'credited' | 'duplicate'> {
    const key = `${record.assetId}:${record.bankTxId}`;
    const existing = this.bankDeposits.get(key);
    if (existing?.status === 'credited' || existing?.status === 'rejected') return 'duplicate';
    if (!(await this.creditDeposit(delta, op))) return 'duplicate';
    this.bankDeposits.set(key, {
      ...existing,
      ...record,
      status: 'credited',
      operationId: op.id,
    });
    if (record.reference) await this.markDepositIntentUsed(record.reference);
    return 'credited';
  }

  async createPaymentIntent(
    record: PaymentIntentRecord,
  ): Promise<{ record: PaymentIntentRecord; created: boolean }> {
    const key = record.idempotencyKey
      ? `${record.account}:${record.assetId}:${record.idempotencyKey}`
      : undefined;
    if (key) {
      const existingId = this.paymentByClientKey.get(key);
      const existing = existingId ? this.paymentIntents.get(existingId) : undefined;
      if (existing) return { record: { ...existing }, created: false };
    }
    if (this.paymentIntents.has(record.id)) {
      return { record: { ...this.paymentIntents.get(record.id)! }, created: false };
    }
    this.paymentIntents.set(record.id, { ...record });
    if (key) this.paymentByClientKey.set(key, record.id);
    if (record.providerIntentId) {
      this.paymentByProvider.set(
        `${record.provider}:${record.providerIntentId}`,
        record.id,
      );
    }
    if (record.providerChargeId) {
      this.paymentByProvider.set(
        `${record.provider}:${record.providerChargeId}`,
        record.id,
      );
    }
    return { record: { ...record }, created: true };
  }

  async getPaymentIntent(id: string): Promise<PaymentIntentRecord | undefined> {
    const record = this.paymentIntents.get(id);
    return record ? { ...record } : undefined;
  }

  async findPaymentIntentByProvider(
    provider: PaymentIntentRecord['provider'],
    providerIntentId: string,
  ): Promise<PaymentIntentRecord | undefined> {
    const id = this.paymentByProvider.get(`${provider}:${providerIntentId}`);
    if (!id) return undefined;
    return this.getPaymentIntent(id);
  }

  async savePaymentIntent(record: PaymentIntentRecord): Promise<void> {
    this.paymentIntents.set(record.id, { ...record });
    if (record.providerIntentId) {
      this.paymentByProvider.set(
        `${record.provider}:${record.providerIntentId}`,
        record.id,
      );
    }
    if (record.providerChargeId) {
      this.paymentByProvider.set(
        `${record.provider}:${record.providerChargeId}`,
        record.id,
      );
    }
    if (record.idempotencyKey) {
      this.paymentByClientKey.set(
        `${record.account}:${record.assetId}:${record.idempotencyKey}`,
        record.id,
      );
    }
  }

  async recordPaymentEvent(event: PaymentEventRecord): Promise<boolean> {
    const key = `${event.provider}:${event.providerEventId}`;
    if (this.paymentEvents.has(key)) return false;
    this.paymentEvents.set(key, { ...event });
    return true;
  }

  async getPaymentEvent(
    provider: PaymentEventRecord['provider'],
    providerEventId: string,
  ): Promise<PaymentEventRecord | undefined> {
    const record = this.paymentEvents.get(`${provider}:${providerEventId}`);
    return record ? { ...record } : undefined;
  }

  async markPaymentEventProcessed(
    provider: PaymentEventRecord['provider'],
    providerEventId: string,
    error?: string,
  ): Promise<void> {
    const key = `${provider}:${providerEventId}`;
    const existing = this.paymentEvents.get(key);
    if (!existing) return;
    this.paymentEvents.set(key, {
      ...existing,
      processedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    });
  }

  async creditPaymentDeposit(
    record: PaymentIntentRecord,
    op: Operation,
    delta: ReserveDelta,
  ): Promise<'credited' | 'duplicate'> {
    const existing = this.paymentIntents.get(record.id);
    if (existing?.status === 'succeeded' && existing.operationId) return 'duplicate';
    if (!(await this.creditDeposit(delta, op))) return 'duplicate';
    this.paymentIntents.set(record.id, {
      ...existing,
      ...record,
      status: 'succeeded',
      operationId: op.id,
    });
    if (record.providerIntentId) {
      this.paymentByProvider.set(
        `${record.provider}:${record.providerIntentId}`,
        record.id,
      );
    }
    if (record.providerChargeId) {
      this.paymentByProvider.set(
        `${record.provider}:${record.providerChargeId}`,
        record.id,
      );
    }
    return 'credited';
  }

  async createBigSale(
    record: BigSaleRecord,
  ): Promise<{ record: BigSaleRecord; created: boolean }> {
    if (record.idempotencyKey) {
      for (const existing of this.bigSales.values()) {
        if (existing.account === record.account
          && existing.idempotencyKey === record.idempotencyKey) {
          return { record: { ...existing }, created: false };
        }
      }
    }
    if (this.bigSales.has(record.id)) {
      return { record: { ...this.bigSales.get(record.id)! }, created: false };
    }
    this.bigSales.set(record.id, { ...record });
    return { record: { ...record }, created: true };
  }

  async getBigSale(id: string): Promise<BigSaleRecord | undefined> {
    const record = this.bigSales.get(id);
    return record ? { ...record } : undefined;
  }

  async findBigSaleByProvider(
    provider: BigSaleRecord['provider'],
    providerIntentId: string,
  ): Promise<BigSaleRecord | undefined> {
    for (const record of this.bigSales.values()) {
      if (record.provider !== provider) continue;
      if (record.providerIntentId === providerIntentId
        || record.providerChargeId === providerIntentId) {
        return { ...record };
      }
    }
    return undefined;
  }

  async findBigSaleByOperation(operationId: string): Promise<BigSaleRecord | undefined> {
    for (const record of this.bigSales.values()) {
      if (record.operationId === operationId) return { ...record };
    }
    return undefined;
  }

  async listBigSales(account: string, limit: number): Promise<BigSaleRecord[]> {
    return [...this.bigSales.values()]
      .filter((record) => record.account === account)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(0, limit))
      .map((record) => ({ ...record }));
  }

  async saveBigSale(record: BigSaleRecord): Promise<void> {
    const existing = this.bigSales.get(record.id);
    if (!existing) {
      this.bigSales.set(record.id, { ...record });
      return;
    }
    // Mirror the Postgres guard: a stale webhook record cannot downgrade a
    // paid/risk sale or erase its operation/payment references.
    const status = guardBigSaleStatus(
      existing.status,
      !!existing.operationId,
      record.status,
    );
    this.bigSales.set(record.id, {
      ...existing,
      ...record,
      status,
      operationId: record.operationId ?? existing.operationId,
      providerIntentId: record.providerIntentId ?? existing.providerIntentId,
      providerChargeId: record.providerChargeId ?? existing.providerChargeId,
      checkoutUrl: record.checkoutUrl ?? existing.checkoutUrl,
    });
  }

  async completeBigSale(
    record: BigSaleRecord,
    op: Operation,
  ): Promise<'credited' | 'duplicate'> {
    const existing = this.bigSales.get(record.id);
    if (!existing) throw new Error(`unknown big sale: ${record.id}`);
    if (existing.operationId || existing.status === 'paid') return 'duplicate';
    if (existing.status === 'refunded' || existing.status === 'disputed'
      || existing.status === 'failed' || existing.status === 'expired') {
      return 'duplicate';
    }
    if (this.operations.has(op.id)) return 'duplicate';
    await this.saveOperation(op);
    this.bigSales.set(record.id, {
      ...existing,
      ...record,
      status: 'paid',
      operationId: op.id,
    });
    return 'credited';
  }

  async putRedeemRequest(
    record: RedeemIntentRecord,
    op: Operation,
    debitRaw: bigint,
    options: { reserveDeltaRaw?: bigint; admission?: BridgeAdmission } = {},
  ): Promise<RedeemRequestResult> {
    const key = `${record.assetId}:${record.account}:${record.nonce}`;
    const hashTaken = [...this.redeemIntents.values()]
      .some((entry) => entry.intentHash === record.intentHash);
    // The L1 funding output may authorize exactly one release.
    const refTaken = !!op.ref && this.byKey.has(`chain:${chainKey(op.ref)}`);
    if (this.redeemIntents.has(key) || hashTaken || refTaken || this.operations.has(op.id)) {
      return { ok: false, reason: 'replay' };
    }
    if (options.admission) {
      // Synchronous by design: the check and the insert below must not yield to
      // a second request in between (that race is what the transaction-level
      // advisory lock prevents in Postgres). Mirrors
      // `sumCapReservingBridgeMints` exactly, including a `failed` wrap whose
      // mint may be retried.
      let reserved = 0n;
      for (const existing of this.operations.values()) {
        if (existing.assetId !== record.assetId || existing.kind !== 'wrap') continue;
        if (existing.status === 'completed' || existing.status === 'refunded') continue;
        reserved += BigInt(existing.l1AmountRaw);
      }
      const amount = BigInt(record.amountRaw);
      if (options.admission.onChainRaw + reserved + amount > options.admission.maxSupplyRaw) {
        return { ok: false, reason: 'exceeds-cap' };
      }
    }
    this.redeemIntents.set(key, { ...record });
    await this.saveOperation(op);
    const delta = options.reserveDeltaRaw ?? 0n;
    if (delta > 0n) {
      const current = this.reserves.get(record.assetId) ?? {
        assetId: record.assetId,
        reserveRaw: 0n,
        supplyRaw: 0n,
        dustRaw: 0n,
      };
      this.reserves.set(record.assetId, {
        ...current,
        reserveRaw: current.reserveRaw + delta,
      });
    }
    const balance = this.balances.get(`${record.assetId}:${record.account}`);
    if (balance && balance.availableRaw >= debitRaw) {
      this.balances.set(`${record.assetId}:${record.account}`, {
        ...balance,
        availableRaw: balance.availableRaw - debitRaw,
        pendingRaw: balance.pendingRaw + debitRaw,
      });
      return { ok: true, debited: true };
    }
    return { ok: true, debited: false };
  }

  async putTransfer(op: Operation, debitRaw: bigint): Promise<TransferReserveResult> {
    if (this.operations.has(op.id)) return 'replay';
    if (op.idempotencyKey && this.byKey.has(`idem:${op.idempotencyKey}`)) return 'replay';
    const key = `${op.assetId}:${op.account}`;
    const balance = this.balances.get(key);
    if (!balance || balance.availableRaw < debitRaw) return 'insufficient';
    this.balances.set(key, {
      ...balance,
      availableRaw: balance.availableRaw - debitRaw,
      pendingRaw: balance.pendingRaw + debitRaw,
    });
    await this.saveOperation(op);
    return 'reserved';
  }

  async reserveMint(
    operationId: string,
    assetId: string,
    amountRaw: bigint,
    caps: MintCaps,
    expectedClaim?: number,
  ): Promise<MintReserveResult> {
    const op = this.operations.get(operationId);
    if (expectedClaim !== undefined && (op?.status !== 'processing' || op.attempts !== expectedClaim)) return 'claim-lost';
    // Idempotent: a requeue after a crash already holds this operation's slot.
    if (this.mintReservations.has(operationId)) return 'reserved';
    if (amountRaw <= 0n || amountRaw > caps.maxMintRaw) return 'exceeds';
    const reserve = this.reserves.get(assetId);
    if (!reserve) return 'exceeds';
    let pending = 0n;
    for (const entry of this.mintReservations.values()) {
      if (entry.assetId === assetId) pending += entry.amountRaw;
    }
    const after = reserve.supplyRaw + pending + amountRaw;
    if (after > reserve.reserveRaw || after > caps.maxSupplyRaw) return 'exceeds';
    this.mintReservations.set(operationId, { assetId, amountRaw });
    return 'reserved';
  }

  async releaseMintReservation(operationId: string): Promise<void> {
    this.mintReservations.delete(operationId);
  }

  async sumPendingBridgeMints(assetId: string): Promise<bigint> {
    let total = 0n;
    for (const op of this.operations.values()) {
      if (op.assetId !== assetId || op.kind !== 'wrap') continue;
      if (op.status !== 'pending' && op.status !== 'processing') continue;
      if (!hasRecordedPayout(op)) continue;
      total += BigInt(op.l1AmountRaw);
    }
    return total;
  }

  async sumPendingBridgeUnwraps(assetId: string): Promise<bigint> {
    let total = 0n;
    for (const op of this.operations.values()) {
      if (op.assetId !== assetId || op.kind !== 'unwrap') continue;
      if (op.status !== 'pending' && op.status !== 'processing') continue;
      total += BigInt(op.l1AmountRaw);
    }
    return total;
  }

  async sumPaidBridgeUnwraps(assetId: string): Promise<bigint> {
    let total = 0n;
    for (const op of this.operations.values()) {
      if (op.assetId !== assetId || op.kind !== 'unwrap' || op.status === 'completed') continue;
      if (op.status === 'refunded') continue;
      if (!hasRecordedPayout(op)) continue;
      total += BigInt(op.l1AmountRaw);
    }
    return total;
  }

  async sumBridgeUnwraps(assetId: string): Promise<bigint> {
    let total = 0n;
    for (const op of this.operations.values()) {
      if (op.assetId !== assetId || op.kind !== 'unwrap' || op.status === 'refunded') continue;
      total += BigInt(op.l1AmountRaw);
    }
    return total;
  }

  async sumAdmittedBridgeMints(assetId: string): Promise<bigint> {
    let total = 0n;
    for (const op of this.operations.values()) {
      if (op.assetId !== assetId || op.kind !== 'wrap') continue;
      if (op.status === 'completed' || op.status === 'refunded') continue;
      // A recorded payout is already in the contract's totalSupply.
      if (hasRecordedPayout(op)) continue;
      total += BigInt(op.l1AmountRaw);
    }
    return total;
  }

  async sumCapReservingBridgeMints(assetId: string): Promise<bigint> {
    let total = 0n;
    for (const op of this.operations.values()) {
      if (op.assetId !== assetId || op.kind !== 'wrap') continue;
      if (op.status === 'completed' || op.status === 'refunded') continue;
      total += BigInt(op.l1AmountRaw);
    }
    return total;
  }

  async countRedeemRefsAtZero(): Promise<number> {
    return [...this.operations.values()].filter((op) => (
      op.kind === 'redeem' && op.status !== 'completed' && op.ref?.logIndex === 0
    )).length;
  }

  async settleOperation(op: Operation, effect: SettleEffect, expectedClaim?: number): Promise<boolean> {
    const current = this.operations.get(op.id);
    if (!current) throw new Error(`unknown operation: ${op.id}`);
    if (current.status === 'completed') return false;
    if (expectedClaim !== undefined && (current.status !== 'processing' || current.attempts !== expectedClaim)) return false;
    const amount = effect.amountRaw;
    const balanceKey = `${op.assetId}:${op.account}`;
    const balance = this.balances.get(balanceKey) ?? {
      assetId: op.assetId,
      account: op.account,
      availableRaw: 0n,
      pendingRaw: 0n,
    };
    if (effect.kind === 'mint') {
      const reserve = this.reserves.get(op.assetId);
      if (!reserve) throw new Error(`no reserve credited for ${op.assetId}`);
      if (reserve.supplyRaw + amount > reserve.reserveRaw) {
        throw new Error('settlement would exceed the reserve');
      }
      this.reserves.set(op.assetId, { ...reserve, supplyRaw: reserve.supplyRaw + amount });
      this.balances.set(balanceKey, { ...balance, availableRaw: balance.availableRaw + amount });
      // The reservation is consumed by the settlement (idempotent if absent).
      this.mintReservations.delete(op.id);
    } else if (effect.kind === 'wrap') {
      // ERC-20 supply grows, but the user was paid on Ethereum: no L1 balance.
      const reserve = this.reserves.get(op.assetId);
      if (!reserve) throw new Error(`no reserve credited for ${op.assetId}`);
      if (reserve.supplyRaw + amount > reserve.reserveRaw) {
        throw new Error('settlement would exceed the reserve');
      }
      this.reserves.set(op.assetId, { ...reserve, supplyRaw: reserve.supplyRaw + amount });
      this.mintReservations.delete(op.id);
    } else if (effect.kind === 'big_buy') {
      // Direct fiat sale of native BIG from the issuer's L1 float: the L1
      // payment is the whole movement, so there is no reserve/supply credit.
    } else if (effect.kind === 'unwrap') {
      // The ERC-20 was received in custody; retire supply and reserve, never a
      // holder pending amount (the L1 side was not debited).
      const reserve = this.reserves.get(op.assetId);
      if (!reserve) throw new Error(`no reserve credited for ${op.assetId}`);
      this.reserves.set(op.assetId, {
        ...reserve,
        supplyRaw: reserve.supplyRaw > amount ? reserve.supplyRaw - amount : 0n,
        reserveRaw: reserve.reserveRaw > amount ? reserve.reserveRaw - amount : 0n,
      });
    } else if (effect.kind === 'release') {
      const reserve = this.reserves.get(op.assetId);
      if (!reserve) throw new Error(`no reserve credited for ${op.assetId}`);
      this.reserves.set(op.assetId, {
        ...reserve,
        supplyRaw: reserve.supplyRaw > amount ? reserve.supplyRaw - amount : 0n,
        reserveRaw: reserve.reserveRaw > amount ? reserve.reserveRaw - amount : 0n,
      });
      this.balances.set(balanceKey, {
        ...balance,
        pendingRaw: balance.pendingRaw > amount ? balance.pendingRaw - amount : 0n,
      });
    } else {
      this.balances.set(balanceKey, {
        ...balance,
        pendingRaw: balance.pendingRaw > amount ? balance.pendingRaw - amount : 0n,
      });
    }
    this.operations.set(op.id, { ...op, status: 'completed' });
    return true;
  }
}
