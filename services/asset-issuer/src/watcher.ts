/**
 * Deposit and redemption watcher.
 *
 * Observes the outside world and turns it into operations. It never mints and
 * never releases: it records an intent and credits the reserve, so a crash after
 * the observation but before the mint is resumable.
 *
 * Two rules are enforced here rather than left to the executor:
 *
 * 1. **Finality.** An observation above the finalized block is deferred, not
 *    recorded. Minting on confirmations means a reorg leaves unbacked supply and
 *    the only remedy is a burn the holder never authorised.
 * 2. **Idempotency.** The observation is keyed `(chain, txHash, logIndex)`; the
 *    unique index in `schema.sql` makes a second pass a no-op.
 */

import { findAssetConfig, type AssetConfig } from './config.js';
import {
  chainKey,
  isFinalized,
  toL1Amount,
  type Operation,
} from './domain.js';
import type { Store } from './store.js';

/** An external transfer *into* our custody. */
export interface DepositObservation {
  assetId: string;
  account: string;
  /** Amount at the external asset's own decimals. */
  externalRaw: string;
  chain: string;
  txHash: string;
  logIndex: number;
  blockNumber: number;
}

/** An L1 transfer *into* the issuer's token address (the redemption request). */
export interface RedemptionObservation {
  assetId: string;
  account: string;
  /** Amount at the L1 scale (already 6 dp). */
  l1Raw: string;
  chain: string;
  txHash: string;
  logIndex: number;
  blockNumber: number;
}

/** Per-window control passed to `ChainClient.deposits`. */
export interface ScanWindowOptions {
  /**
   * Epoch milliseconds after which a batched scan must stop and yield to
   * settlement. A client checks it before every request and bounds each request
   * by the remaining time, so one slow window cannot outlive the pass budget.
   */
  deadline?: number;
  /**
   * Zero-based (asset, address-batch) unit to scan first. Persisted by the
   * caller after every completed batch so a budget stop resumes inside the same
   * window instead of restarting at the first address forever.
   */
  startBatch?: number;
  /**
   * Fingerprint of the plan that produced `startBatch`. A client whose current
   * watch plan differs must ignore `startBatch` and replay from zero; the same
   * index against a different asset/address list can skip a batch.
   */
  planFingerprint?: string;
  /**
   * Fixed serialized watch plan for this open window. When present the client
   * scans exactly that plan; newly allocated addresses do not change indexes.
   */
  plan?: string;
  /**
   * Persist a newly built plan before the first batch of the window. The third
   * argument is the effective restart index for that plan (zero when the old
   * checkpoint cannot be reused), so a plan and its index are written together.
   */
  onPlan?: (plan: string, planFingerprint?: string, startBatch?: number) => Promise<void> | void;
  /**
   * Receives each batch's observations before that batch is checkpointed. The
   * caller records them immediately, so progress never advances past a batch
   * whose deposits were discarded.
   */
  onObservations?: (observations: DepositObservation[]) => Promise<void> | void;
  /** Called with the next batch index and the current plan fingerprint. */
  onBatch?: (nextBatch: number, planFingerprint?: string) => Promise<void> | void;
}

/**
 * The scan reached its pass deadline mid-window. The caller must leave that
 * window's block cursor unchanged and run settlement; `partial` carries the
 * observations already recorded from completed batches.
 */
export class ScanBudgetExceededError extends Error {
  partial?: ScanResult;

  constructor(message = 'deposit scan budget exhausted') {
    super(message);
    this.name = 'ScanBudgetExceededError';
  }
}

export interface ChainClient {
  finalizedBlock(chain: string, deadline?: number): Promise<number>;
  /**
   * Deposit observations for `fromBlock … toBlock` (inclusive). When `toBlock`
   * is omitted the client uses its own window; the CLI always passes one so it
   * can advance the persisted cursor by exactly the range it scanned.
   */
  deposits(fromBlock: number, toBlock?: number, options?: ScanWindowOptions): Promise<DepositObservation[]>;
  redemptions(fromBlock: number): Promise<RedemptionObservation[]>;
  /** Inclusive window the client scans per `deposits` call, for cursor advance. */
  readonly depositWindow?: number;
}

export interface WatcherOptions {
  store: Store;
  client: ChainClient;
  assets: AssetConfig[];
  now: () => string;
  newId: () => string;
  /**
   * One finality snapshot for the whole scan. Asking a load-balanced RPC per
   * observation can see a lagging replica on the second call and defer a deposit
   * the caller has already moved past, losing it. The caller computes the head
   * once per window and passes it here.
   */
  finalizedBlock?: number;
  /**
   * Epoch-ms deadline for the whole scan. Forwarded to the finality read and to
   * `deposits`, whose client stops mid-window and throws
   * `ScanBudgetExceededError` rather than starting another batch; the caller
   * then leaves the cursor alone and settles.
   */
  deadline?: number;
  /** First batch in this window (persisted from a previous truncated pass). */
  startBatch?: number;
  /** Fingerprint of the plan that produced `startBatch`. */
  planFingerprint?: string;
  /** Fixed plan for this open window (see `ScanWindowOptions.plan`). */
  plan?: string;
  /** Persist a newly built plan (and its effective restart index) before scanning. */
  onPlan?: (plan: string, planFingerprint?: string, startBatch?: number) => Promise<void> | void;
  /** Persist the next batch and plan fingerprint after observations are accepted. */
  onBatch?: (nextBatch: number, planFingerprint?: string) => Promise<void> | void;
}

export interface ScanResult {
  recorded: number;
  skipped: number;
  deferred: number;
}

export async function scanDeposits(
  options: WatcherOptions,
  fromBlock = 0,
  toBlock?: number,
): Promise<ScanResult> {
  const { store, client, assets, now, newId } = options;
  const result: ScanResult = { recorded: 0, skipped: 0, deferred: 0 };

  const record = async (observation: DepositObservation): Promise<void> => {
    const asset = findAssetConfig(assets, observation.assetId);
    if (!asset || !asset.enabled) {
      result.skipped += 1;
      return;
    }
    const finalized = options.finalizedBlock
      ?? (await client.finalizedBlock(observation.chain, options.deadline));
    if (!isFinalized(finalized, observation.blockNumber)) {
      result.deferred += 1;
      return;
    }
    const key = chainKey(observation);
    if (await store.findOperationByKey(key)) {
      result.skipped += 1;
      return;
    }
    const { l1, dust } = toL1Amount(observation.externalRaw, asset.externalDecimals, asset.l1Decimals);
    if (l1 <= 0n) {
      // Below one L1 unit: real value, but not representable. Record nothing and
      // report it rather than rounding a holder's deposit away.
      result.skipped += 1;
      return;
    }

    const timestamp = now();
    const bridge = !!asset.bridge;
    const operation: Operation = {
      id: newId(),
      // A bridge deposit is an unwrap: ERC-20 BIG in custody must be paid on L1.
      // A normal ERC-20 deposit is backed by external value and must be minted.
      kind: bridge ? 'unwrap' : 'deposit',
      assetId: asset.assetId,
      account: observation.account,
      amountRaw: observation.externalRaw,
      l1AmountRaw: l1.toString(),
      status: 'pending',
      ref: {
        chain: observation.chain,
        txHash: observation.txHash,
        logIndex: observation.logIndex,
      },
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    // Reserve credit and the operation are one write: a crash between them used
    // to credit the same deposit twice on the next pass. A wrap/unwrap deposit
    // is not new reserve — the wrapped supply is already backed by L1 custody,
    // and the reserve is only retired when the L1 payout settles.
    const recorded = await store.creditDeposit({
      assetId: asset.assetId,
      reserveDeltaRaw: bridge ? 0n : l1,
      dustDeltaRaw: bridge ? 0n : dust,
    }, operation);
    if (recorded) result.recorded += 1;
    else result.skipped += 1;
  };

  let observations: DepositObservation[];
  try {
    observations = await client.deposits(fromBlock, toBlock, {
      deadline: options.deadline,
      startBatch: options.startBatch,
      planFingerprint: options.planFingerprint,
      plan: options.plan,
      onPlan: options.onPlan,
      // A later budget stop must not persist a checkpoint past an observation
      // that still needs to be retried.
      onBatch: (nextBatch, planFingerprint) => result.deferred === 0
        ? options.onBatch?.(nextBatch, planFingerprint)
        : undefined,
      // A batched client hands each batch over as soon as it completes; the
      // caller checkpoints the next batch only after these observations are
      // durably recorded.
      onObservations: async (batch) => {
        for (const observation of batch) await record(observation);
      },
    });
  } catch (error) {
    if (error instanceof ScanBudgetExceededError) error.partial = result;
    throw error;
  }
  // Clients that do not stream batches return the whole window here.
  for (const observation of observations) await record(observation);
  return result;
}

export async function scanRedemptions(options: WatcherOptions, fromBlock = 0): Promise<ScanResult> {
  const { store, client, assets, now, newId } = options;
  const result: ScanResult = { recorded: 0, skipped: 0, deferred: 0 };

  for (const observation of await client.redemptions(fromBlock)) {
    const asset = findAssetConfig(assets, observation.assetId);
    if (!asset || !asset.enabled) {
      result.skipped += 1;
      continue;
    }
    const finalized = options.finalizedBlock ?? (await client.finalizedBlock(observation.chain));
    if (!isFinalized(finalized, observation.blockNumber)) {
      result.deferred += 1;
      continue;
    }
    const key = chainKey(observation);
    if (await store.findOperationByKey(key)) {
      result.skipped += 1;
      continue;
    }
    const l1 = BigInt(observation.l1Raw);
    if (l1 <= 0n) {
      result.skipped += 1;
      continue;
    }

    const timestamp = now();
    const operation: Operation = {
      id: newId(),
      kind: 'withdrawal',
      assetId: asset.assetId,
      account: observation.account,
      amountRaw: observation.l1Raw,
      l1AmountRaw: l1.toString(),
      status: 'pending',
      ref: {
        chain: observation.chain,
        txHash: observation.txHash,
        logIndex: observation.logIndex,
      },
      attempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await store.saveOperation(operation);
    result.recorded += 1;
  }
  return result;
}
