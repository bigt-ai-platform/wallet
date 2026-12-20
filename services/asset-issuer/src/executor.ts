/**
 * Executor: the only place value is created or destroyed.
 *
 * It advances `pending` operations in a straight line — mint on L1 for a
 * deposit, release the external asset for a withdrawal, move a distributor
 * transfer — and it re-checks the invariants at execution time, not just at
 * request time. A mint that would push supply past the reserve fails here even
 * if a concurrent request slipped past the HTTP check.
 *
 * Key material never enters this module: `L1Minter` and `Treasury` are injected
 * adapters over an HSM/MPC signer.
 */

import { findAssetConfig, type AssetConfig } from './config.js';
import {
  fromL1Amount,
  isExternalPayoutKind,
  withinCaps,
  type ExternalPayoutStatus,
  type Operation,
  type OperationStatus,
  type ReserveEntry,
} from './domain.js';
import type { SettleEffect, Store } from './store.js';
import { hasUsablePayout, isMalformedExternalPayout } from './store.js';

export interface SignerContext {
  /** Stable key so an HSM/MPC signer can return the same payout on a retry. */
  operationId: string;
}

export interface L1Minter {
  /**
   * Reissue the asset's token to the issuer wallet. Split from `pay` so the
   * issuance reference is durable before the risky payment step: a retry then
   * skips reissuance and only pays. `operationId` lets an HSM/MPC command
   * return the same transaction on a retry.
   */
  issue(assetId: string, l1Raw: string, context: SignerContext): Promise<{ txHash: string }>;
  /** Drain signatures and pay the holder. */
  pay(
    assetId: string,
    account: string,
    l1Raw: string,
    context: SignerContext,
  ): Promise<{ txHash: string }>;
}

export interface Treasury {
  /**
   * Release `externalRaw` of the external asset to the verified `destination`.
   * `account` is the L1 account that authorized it (audit/attribution); the
   * signer must not treat it as an external address.
   */
  release(
    assetId: string,
    account: string,
    destination: string,
    externalRaw: string,
    context?: SignerContext,
  ): Promise<{ txHash: string }>;
  /**
   * Mint `externalRaw` of the bridge ERC-20 to `destination` for a `wrap`.
   * Optional so deployments without a bridge keep the release-only adapter;
   * the executor claims wrap work only when this exists (fail closed, queued).
   */
  mintWrapped?(
    assetId: string,
    destination: string,
    externalRaw: string,
    context?: SignerContext,
  ): Promise<{ txHash: string }>;
}

export interface TransferExecutor {
  transfer(assetId: string, from: string, to: string, l1Raw: string): Promise<{ txHash: string }>;
}

/**
 * Re-checks an observed deposit against the source chain at execution time.
 * A DB row alone must not authorize a mint: the `(chain, txHash, logIndex)`
 * must still exist, still match amount/account, and still be finalized.
 */
export type DepositVerifier = (operation: Operation, asset: AssetConfig) => Promise<boolean>;

/**
 * Re-checks that a redemption is backed by its L1 funding transfer at execution
 * time. A signed intent proves *who* chose the destination; the confirmed L1
 * return proves the tokens were actually given up.
 */
export type RedemptionVerifier = (operation: Operation, asset: AssetConfig) => Promise<boolean>;

/**
 * Confirms a recorded external payout on its chain. A persisted hash is the
 * durable "do not send again" marker; this verifier is what proves the holder
 * actually received the tokens before the ledger settles.
 */
export type PayoutVerifier = (
  operation: Operation,
  asset: AssetConfig,
) => Promise<ExternalPayoutStatus>;

/**
 * Confirms an `unwrap` payout on the Bigt-Ai L1: a recorded L1 transaction hash
 * is only evidence when it carries a confirmed output of the exact token and
 * amount to the operation's account. Unlike `redemption`, the destination is
 * the user's L1 account, so this cannot reuse the custody-address verifier.
 */
export type L1PayoutVerifier = (operation: Operation, asset: AssetConfig) => Promise<boolean>;

export interface ExecutorOptions {
  store: Store;
  assets: AssetConfig[];
  l1: L1Minter;
  treasury: Treasury;
  transfers?: TransferExecutor;
  now: () => string;
  /** Required for chain-observed `deposit` operations (fail closed if absent). */
  verifyDeposit?: DepositVerifier;
  /** Required for every release (fail closed if absent). */
  verifyRedemption?: RedemptionVerifier;
  /**
   * Required before settling an external (Ethereum) payout. Without it a stored
   * transaction hash is only an unproven claim; settlement stays queued/fails
   * closed rather than retiring supply.
   */
  verifyPayout?: PayoutVerifier;
  /** Confirms an `unwrap` payout on L1. Required to execute unwraps. */
  verifyL1Payout?: L1PayoutVerifier;
  /**
   * Immutable ERC-20 `cap()` reader. The configured `maxSupplyRaw` can exceed
   * the deployed cap; using the smaller value here keeps a wrap from being
   * minted (and reverting) after the user's L1 BIG is already in custody.
   */
  contractCap?: (asset: AssetConfig) => Promise<bigint>;
  /** Master operator switch for bridge work (BRIDGE_LIVE). */
  bridgeEnabled?: boolean;
  /** False when the EVM mint adapter/payout verifier is unavailable. */
  wrapEnabled?: boolean;
  /** False when the L1 payout signer is unavailable (unwrap stays queued). */
  unwrapEnabled?: boolean;
  /** False when the direct BIG sale is disabled (paid rows stay queued). */
  bigSaleEnabled?: boolean;
  /**
   * Current ERC-20 `totalSupply()` reader. The contract cap bounds cumulative
   * minted supply, while the ledger supply falls on unwrap: without this the
   * executor can sign a mint the contract then reverts, stranding L1 BIG.
   */
  externalSupply?: (asset: AssetConfig) => Promise<bigint>;
  /**
   * False when this deployment cannot mint (signing disabled or no signer).
   * Mint/deposit work is then **not claimed**, so it stays queued instead of
   * failing and needing a manual requeue once signing is enabled.
   */
  mintingEnabled?: boolean;
  /** False when no treasury release is wired; withdrawal/redeem stays queued. */
  releaseEnabled?: boolean;
  /**
   * The deposit scanner is failing. Unpaid deposits are then handed back to
   * `pending` instead of being failed: receipt verification depends on the same
   * RPC, so a failure here says nothing about the deposit itself.
   */
  deferDeposits?: boolean;
}

export interface RunResult {
  completed: number;
  failed: number;
  skipped: number;
}

const MINT_KINDS = new Set<Operation['kind']>(['deposit', 'mint']);
const RELEASE_KINDS = new Set<Operation['kind']>(['withdrawal', 'redeem']);

/**
 * The claim is no longer ours: another worker recovered and re-claimed the row.
 * Signing now would duplicate its work, so the executor aborts this operation
 * without writing to it.
 */
export class ClaimLostError extends Error {
  constructor(operationId: string) {
    super(`claim for ${operationId} was reclaimed by another worker; aborting without signing`);
    this.name = 'ClaimLostError';
  }
}

async function saveOwned(store: Store, op: Operation): Promise<void> {
  if (!(await store.saveClaim(op))) throw new ClaimLostError(op.id);
}

class LatePayoutError extends Error {}
class ReceiptWriteError extends Error {}
/** The payout is broadcast but not finalized yet: keep the row queued. */
class PayoutPendingError extends Error {}
/**
 * The bridge is paused/disabled between intake and execution. This is
 * operational, not a failure: keep the row `pending` so unpausing resumes it
 * (an unwrap may already be in custody; failing it strands the transfer).
 */
class BridgeDeferredError extends Error {}

/**
 * Require a successful, finalized payout receipt before retiring supply. The
 * hash stays recorded either way, so a retry never broadcasts again.
 */
async function requirePayoutConfirmed(
  operation: Operation,
  asset: AssetConfig,
  verifier: PayoutVerifier | undefined,
): Promise<void> {
  if (!isExternalPayoutKind(operation.kind) || !hasUsablePayout(operation)) return;
  if (!verifier) {
    throw new Error('external payout verification is not configured (set ETH_RPC_URL)');
  }
  const status = await verifier(operation, asset);
  if (status === 'confirmed') return;
  if (status === 'pending') {
    throw new PayoutPendingError(
      `payout ${operation.payoutRef} is not finalized yet; settlement will retry`,
    );
  }
  if (status === 'reverted') {
    throw new Error(`payout ${operation.payoutRef} reverted on chain: reconcile before retrying`);
  }
  throw new Error(
    `payout ${operation.payoutRef} does not match the expected token, destination and amount`,
  );
}

async function persistPayout(store: Store, op: Operation, txHash: string): Promise<void> {
  try {
    if (await store.recordPayout(op.id, op.attempts, txHash)) return;
  } catch (cause) {
    // If the database itself is unavailable, leave a reconciliation reference in the worker log.
    console.error('issuer payout receipt write failed', { operationId: op.id, attempt: op.attempts, txHash });
    throw new ReceiptWriteError(`could not record payout ${txHash} for ${op.id} (attempt ${op.attempts})`, { cause });
  }
  console.error('issuer payout received after claim loss', { operationId: op.id, attempt: op.attempts, txHash });
  throw new LatePayoutError();
}

async function settleOwned(store: Store, op: Operation, effect: SettleEffect): Promise<void> {
  if (!(await store.settleOperation(op, effect, op.attempts))) throw new ClaimLostError(op.id);
}

/** Renew the lease and fail closed when this worker no longer owns the row. */
async function renewOrAbort(store: Store, operation: Operation): Promise<void> {
  if (!(await store.renewClaim(operation.id, operation.attempts))) {
    throw new ClaimLostError(operation.id);
  }
}

/**
 * Hand a claimed row back untouched: this deployment cannot execute it (its
 * signer or adapter is disabled). Writing `pending` keeps the operation
 * available instead of failing it, and the conditional write still proves we own
 * the claim.
 */
async function releaseOwned(store: Store, operation: Operation, now: () => string): Promise<void> {
  await store.saveClaim({
    id: operation.id,
    attempts: operation.attempts,
    status: 'pending',
    error: undefined,
    ...(operation.issuanceRef ? { issuanceRef: operation.issuanceRef } : {}),
    ...(operation.payoutAttemptedAt ? { payoutAttemptedAt: operation.payoutAttemptedAt } : {}),
    updatedAt: now(),
  });
}

/**
 * Minimal asset for settlement-only rows: the payout already happened, so the
 * ledger write must not depend on the asset still being enabled (or configured).
 */
function settlementAsset(assetId: string): AssetConfig {
  return {
    assetId,
    symbol: assetId.toUpperCase(),
    depositKind: 'l1',
    externalDecimals: 0,
    l1Decimals: 0,
    maxSupplyRaw: 0n,
    maxMintRaw: 0n,
    enabled: true,
  };
}

export async function runOnce(options: ExecutorOptions, limit = 50): Promise<RunResult> {
  const { store, assets, l1, treasury, transfers, now, verifyDeposit, verifyRedemption, verifyPayout, verifyL1Payout } = options;
  const result: RunResult = { completed: 0, failed: 0, skipped: 0 };
  // Only claim kinds this deployment can execute: with signing (or the treasury)
  // disabled a claim would fail the operation, and the operator would have to
  // requeue everything once it is enabled. An empty list claims nothing.
  const kinds: Operation['kind'][] = [];
  if (options.mintingEnabled !== false) kinds.push('deposit', 'mint');
  if (options.releaseEnabled !== false) kinds.push('withdrawal', 'redeem');
  if (transfers) kinds.push('transfer');
  // A bridge direction needs both the operator switch and its adapter. Claiming
  // without one would fail the operation instead of leaving it queued.
  const wrapEnabled = options.wrapEnabled ?? (options.bridgeEnabled === true && !!treasury.mintWrapped);
  const unwrapEnabled = options.unwrapEnabled
    ?? (options.bridgeEnabled === true && !!verifyL1Payout);
  if (wrapEnabled && treasury.mintWrapped) kinds.push('wrap');
  if (unwrapEnabled && verifyL1Payout) kinds.push('unwrap');
  if (options.bigSaleEnabled === true && verifyL1Payout) kinds.push('big_buy');
  // No early return on an empty list: a deployment with every signer disabled
  // must still settle rows whose payout is already recorded (that is pure
  // bookkeeping). The store matches `kinds: []` as "no new signing work", and
  // `includeRecordedPayouts` admits exactly those settlement-only rows.
  // Atomic claim: the row is `processing` and owned by this worker before any
  // chain call, so two workers cannot mint the same operation.
  const pending = await store.claimPending(limit, {
    kinds,
    includeRecordedPayouts: true,
    // During an outage the oldest rows are unpaid deposits that must stay put;
    // claiming them first would hide every paid row behind them for the whole
    // outage. Exclude them at claim time instead of returning them afterwards.
    deferDeposits: options.deferDeposits === true,
  });

  for (const operation of pending) {
    try {
      // Ownership lease, checked before anything is written: a batch is claimed
      // in one statement, and a row at the end of it can outlive the stale
      // window if an earlier row is slow.
      await renewOrAbort(store, operation);
      // A recorded payout means the signer already ran: the only remaining work
      // is the ledger write. It must not depend on signing being enabled, the
      // asset still being configured, or the original funding output still being
      // spendable (a treasury payout or a sweep may have consumed it).
      const payable = hasUsablePayout(operation);
      // A reference that exists but is unusable is neither "paid" nor "unpaid":
      // an older signer could have broadcast and reported nothing, a malformed
      // Ethereum hash cannot identify a transaction at all. Never settle it as
      // unpaid work (that credits/burns without a signer) and never sign it
      // again; quarantine for reconciliation. Keep the reference in place so the
      // row cannot silently become signable work.
      if (operation.payoutRef !== undefined && !payable) {
        await saveOwned(store, {
          ...operation,
          status: 'failed',
          payoutAttemptedAt: operation.payoutAttemptedAt ?? now(),
          error: isMalformedExternalPayout(operation)
            ? 'malformed Ethereum payout reference: reconcile on chain before requeue'
            : 'blank payout reference: an earlier signer may have paid; reconcile on chain',
          updatedAt: now(),
        });
        result.failed += 1;
        continue;
      }
      const executable = MINT_KINDS.has(operation.kind)
        ? options.mintingEnabled !== false
        : RELEASE_KINDS.has(operation.kind)
          ? options.releaseEnabled !== false
          : operation.kind === 'transfer'
            ? !!transfers
            : operation.kind === 'wrap'
              ? wrapEnabled && !!treasury.mintWrapped
              : operation.kind === 'unwrap'
                ? unwrapEnabled && !!verifyL1Payout
                : operation.kind === 'big_buy'
                  ? options.bigSaleEnabled === true && !!verifyL1Payout
                  : false;
      if (!payable && !executable) {
        // Claimed only because the store's payout filter disagreed about a blank
        // reference, or the deployment changed mid-pass. Never sign it here.
        await releaseOwned(store, operation, now);
        result.skipped += 1;
        continue;
      }
      if (!payable && (operation.kind === 'deposit' || operation.kind === 'unwrap')
        && options.deferDeposits) {
        // The scanner is down; receipt verification (the same RPC for a
        // deposit and an unwrap) would fail for a reason that says nothing
        // about the observation. Keep it queued for the next pass.
        await releaseOwned(store, operation, now);
        result.skipped += 1;
        continue;
      }
      const asset = findAssetConfig(assets, operation.assetId);
      if (!payable && !asset) {
        await saveOwned(store, {
          ...operation,
          status: 'failed',
          error: `unknown asset: ${operation.assetId}`,
          updatedAt: now(),
        });
        result.failed += 1;
        continue;
      }
      if (!payable && asset && !asset.enabled) {
        // A disabled bridge asset is an operator pause, not bad work: leave the
        // row queued (the user's funds may already be in custody).
        if (operation.kind === 'wrap' || operation.kind === 'unwrap') {
          await releaseOwned(store, operation, now);
          result.skipped += 1;
          continue;
        }
        await saveOwned(store, {
          ...operation,
          status: 'failed',
          error: `disabled asset: ${operation.assetId}`,
          updatedAt: now(),
        });
        result.failed += 1;
        continue;
      }
      const effectiveAsset = asset ?? settlementAsset(operation.assetId);
      if (operation.kind === 'wrap') {
        if (!payable) {
          assertBridgeOpen(effectiveAsset, 'wrap', BigInt(operation.l1AmountRaw));
          if (!operation.ref) throw new Error('wrap has no L1 funding transfer');
          if (!verifyRedemption) {
            throw new Error('wrap funding verification is not configured (set L1_URL + a custody address)');
          }
          let funded: boolean;
          try {
            funded = await verifyRedemption(operation, effectiveAsset);
          } catch (error) {
            // The L1 BIG is already in custody; an unreachable node is an
            // outage, not a bad wrap. Failing it would need a manual requeue.
            throw new BridgeDeferredError(
              `wrap funding could not be verified: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          if (!funded) {
            throw new Error('L1 wrap funding is not confirmed at the bridge custody address');
          }
        }
        await executeWrap(
          store, effectiveAsset, operation, treasury, verifyPayout, options.externalSupply,
          options.contractCap, now,
        );
      } else if (operation.kind === 'unwrap') {
        if (!payable) {
          assertBridgeOpen(effectiveAsset, 'unwrap', BigInt(operation.l1AmountRaw));
          if (!operation.ref) throw new Error('unwrap has no chain reference');
          if (!verifyDeposit) {
            throw new Error('unwrap verification is not configured (set ETH_RPC_URL)');
          }
          let present: boolean;
          try {
            present = await verifyDeposit(operation, effectiveAsset);
          } catch (error) {
            // The token is in custody; an RPC outage must not fail the row.
            throw new BridgeDeferredError(
              `unwrap deposit could not be verified: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          if (!present) {
            throw new Error('unwrap deposit is not present on chain at finality');
          }
        }
        await executeUnwrap(store, effectiveAsset, operation, l1, verifyL1Payout, now);
      } else if (operation.kind === 'big_buy') {
        if (!payable) {
          const sale = await store.findBigSaleByOperation(operation.id);
          if (!sale) throw new Error('big purchase record is missing');
          if (sale.operationId !== operation.id) throw new Error('big purchase is not linked to this operation');
          if (sale.account !== operation.account) throw new Error('big purchase account does not match');
          if (sale.amountRaw !== operation.amountRaw || sale.bigAmountRaw !== operation.l1AmountRaw) {
            throw new Error('big purchase amounts do not match');
          }
          if (sale.status !== 'paid') throw new Error(`big purchase payment is ${sale.status}`);
        }
        await executeBigBuy(store, effectiveAsset, operation, l1, verifyL1Payout, now);
      } else if (MINT_KINDS.has(operation.kind)) {
        if (!payable && operation.kind === 'deposit') {
          if (!operation.ref) throw new Error('deposit has no chain reference');
          if (!verifyDeposit) {
            throw new Error('deposit verification is not configured (set ETH_RPC_URL)');
          }
          if (!(await verifyDeposit(operation, effectiveAsset))) {
            throw new Error('deposit is not present on chain at finality');
          }
        }
        await executeMint(store, effectiveAsset, operation, l1, now);
      } else if (RELEASE_KINDS.has(operation.kind)) {
        if (!payable) {
          if (!operation.ref) {
            throw new Error('release has no L1 funding transfer');
          }
          if (!verifyRedemption) {
            throw new Error('redemption verification is not configured (set L1_URL + L1_ISSUER_KEY)');
          }
          if (!(await verifyRedemption(operation, effectiveAsset))) {
            throw new Error('L1 redemption transfer is not confirmed at the issuer address');
          }
        }
        await executeRelease(store, effectiveAsset, operation, treasury, verifyPayout, now);
      } else if (operation.kind === 'transfer') {
        let settled = operation;
        // A recorded payout means the distributor already ran: verify it on
        // chain, then retry the settlement only, or the same transfer would be
        // paid twice.
        if (!hasUsablePayout(settled)) {
          if (!transfers) throw new Error('transfer executor not configured');
          settled = { ...settled, payoutAttemptedAt: now(), updatedAt: now() };
          await saveOwned(store, settled);
          await renewOrAbort(store, operation);
          const { txHash } = await transfers.transfer(
            effectiveAsset.assetId,
            operation.account,
            operation.externalRef ?? '',
            operation.amountRaw,
          );
          requireEvmTxHash(txHash, 'distributor');
          settled = { ...settled, payoutRef: txHash, updatedAt: now() };
          await persistPayout(store, settled, txHash);
        }
        await requirePayoutConfirmed(settled, effectiveAsset, verifyPayout);
        await settleOwned(store,
          { ...settled, status: 'completed' },
          { kind: 'transfer', amountRaw: BigInt(operation.amountRaw) },
        );
      } else {
        throw new Error(`unsupported operation kind: ${operation.kind}`);
      }
      result.completed += 1;
    } catch (error) {
      if (error instanceof LatePayoutError) {
        result.failed += 1;
        continue;
      }
      if (error instanceof PayoutPendingError) {
        // Not failed work: the payout exists but is not final. Return the row to
        // pending so the next pass re-checks the same hash (never re-signs).
        // Use the latest snapshot so the payout-attempt marker and hash survive.
        const latest = await store.getOperation(operation.id);
        await releaseOwned(store, latest ?? operation, now);
        result.skipped += 1;
        continue;
      }
      if (error instanceof BridgeDeferredError) {
        // Paused/disabled by the operator: leave the row queued so unpausing
        // resumes it, instead of failing work whose funds are already in
        // custody.
        const latest = await store.getOperation(operation.id);
        await releaseOwned(store, latest ?? operation, now);
        result.skipped += 1;
        continue;
      }
      if (error instanceof ClaimLostError) {
        // Another worker owns the row now; touching it would corrupt its state.
        result.skipped += 1;
        continue;
      }
      // Keep a payout/mint hash that was persisted before the failure: on
      // requeue it is the proof that the signer already ran.
      const latest = await store.getOperation(operation.id);
      const saved = await store.saveClaim({
        ...operation,
        ...(latest?.payoutRef ? { payoutRef: latest.payoutRef } : {}),
        ...(latest?.issuanceRef ? { issuanceRef: latest.issuanceRef } : {}),
        ...(latest?.payoutAttemptedAt ? { payoutAttemptedAt: latest.payoutAttemptedAt } : {}),
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        updatedAt: now(),
      });
      if (saved || error instanceof ReceiptWriteError) result.failed += 1;
      else result.skipped += 1;
    }
  }
  return result;
}

/**
 * Bridge directions are paused/limited by operator config, not by the caller.
 * A stale intent or a direct DB row must fail here even if the HTTP check
 * passed before the operator paused the bridge.
 */
function assertBridgeOpen(asset: AssetConfig, direction: 'wrap' | 'unwrap', amountRaw: bigint): void {
  const bridge = asset.bridge;
  if (!bridge) throw new Error(`asset ${asset.assetId} is not a bridge asset`);
  // Paused/disabled is operational: defer, do not fail. A paused unwrap may
  // already hold the user's ERC-20 in custody; failing it would force a manual
  // requeue for something the operator will re-enable.
  if (!asset.enabled) throw new BridgeDeferredError(`bridge asset ${asset.assetId} is disabled`);
  if (bridge.paused) throw new BridgeDeferredError(`bridge ${asset.assetId} is paused`);
  // Limits can change after a deposit/transfer was already made. That is an
  // out-of-band amount the operator must reconcile (the L1 BIG or ERC-20 is
  // already in custody), not work to mark failed with no refund path. Defer it
  // and leave the row visible for the runbook's manual reconciliation.
  if (direction === 'wrap') {
    if (amountRaw < bridge.minWrapRaw || amountRaw > bridge.maxWrapRaw) {
      throw new BridgeDeferredError(
        `wrap amount is outside ${bridge.minWrapRaw}..${bridge.maxWrapRaw}; reconcile manually`,
      );
    }
  } else if (amountRaw < bridge.minUnwrapRaw || amountRaw > bridge.maxUnwrapRaw) {
    throw new BridgeDeferredError(
      `unwrap amount is outside ${bridge.minUnwrapRaw}..${bridge.maxUnwrapRaw}; reconcile manually`,
    );
  }
}

/**
 * `wrap`: the L1 BIG is already in custody (verified before this runs), so the
 * reserve was credited when the intent was stored. The only value movement left
 * is the ERC-20 mint, and it must be recorded before the ledger settles.
 */
async function executeWrap(
  store: Store,
  asset: AssetConfig,
  operation: Operation,
  treasury: Treasury,
  verifyPayout: PayoutVerifier | undefined,
  externalSupply: ((asset: AssetConfig) => Promise<bigint>) | undefined,
  contractCap: ((asset: AssetConfig) => Promise<bigint>) | undefined,
  now: () => string,
): Promise<void> {
  const amount = BigInt(operation.l1AmountRaw);
  let current = operation;

  if (!hasUsablePayout(current)) {
    if (!treasury.mintWrapped) {
      throw new Error('bridge mint is not configured: wire the treasury mint adapter');
    }
    if (!operation.destination) {
      throw new Error('wrap requires a verified EVM destination from a signed intent');
    }
    const destination = requireEvmAddress(operation.destination, 'destination');
    // The contract cap is cumulative minted supply; the ledger cap falls on
    // unwrap. Without this check the API can admit a re-wrap that reverts.
    if (!externalSupply) {
      throw new Error('bridge mint cannot verify the ERC-20 supply cap (set ETH_RPC_URL)');
    }
    let minted: bigint;
    try {
      minted = await externalSupply(asset);
    } catch (error) {
      // A transport failure while reading totalSupply says nothing about the
      // wrap; the L1 BIG is already in custody, so keep the row queued.
      throw new BridgeDeferredError(
        `bridge supply could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let onChainCap: bigint | undefined;
    if (contractCap) {
      try {
        onChainCap = await contractCap(asset);
      } catch (error) {
        // Same reasoning as totalSupply: the funding is already in custody.
        throw new BridgeDeferredError(
          `bridge contract cap could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const maxSupplyRaw = onChainCap !== undefined && onChainCap < asset.maxSupplyRaw
      ? onChainCap
      : asset.maxSupplyRaw;
    if (minted + amount > maxSupplyRaw) {
      throw new Error('wrap would exceed the ERC-20 cumulative mint cap');
    }
    const reserve = await reserveFor(store, asset.assetId);
    // The server credits the reserve atomically with the intent; a row that
    // skipped that step must not mint (a chain mint cannot be undone by a later
    // DB rejection).
    if (reserve.reserveRaw < reserve.supplyRaw + amount) {
      throw new Error('wrap would exceed the bridge reserve; refusing to mint');
    }
    // Serialize headroom with normal mints: two concurrent wraps (or a wrap and
    // a mint) must not both pass the same `supply + amount <= maxSupply` read.
    const reserved = await store.reserveMint(operation.id, asset.assetId, amount, {
      maxSupplyRaw,
      maxMintRaw: asset.maxMintRaw,
    }, operation.attempts);
    if (reserved === 'claim-lost') throw new ClaimLostError(operation.id);
    if (reserved !== 'reserved') {
      throw new Error('wrap would exceed the reserve or the asset cap');
    }
    if (!withinCaps(reserve, amount, {
      maxSupplyRaw,
      maxMintRaw: asset.maxMintRaw,
    })) {
      throw new Error('wrap would exceed the reserve or the asset cap');
    }
    if (!current.payoutAttemptedAt) {
      current = { ...current, payoutAttemptedAt: now(), updatedAt: now() };
      await saveOwned(store, current);
    }
    await renewOrAbort(store, operation);
    const { txHash } = await treasury.mintWrapped(
      asset.assetId,
      destination,
      operation.l1AmountRaw,
      { operationId: operation.id },
    );
    requireEvmTxHash(txHash, 'bridge mint');
    current = { ...current, payoutRef: txHash, updatedAt: now() };
    await persistPayout(store, current, txHash);
  }

  // A mint is only real when its receipt is finalized and carries a Transfer
  // from the zero address to the approved destination. A verifier that throws
  // is an RPC outage: the mint may be mined, so defer instead of failing (and
  // never re-sign — the hash is already recorded).
  try {
    await requirePayoutConfirmed(current, asset, verifyPayout);
  } catch (error) {
    if (error instanceof PayoutPendingError) throw error;
    if (error instanceof Error && /reverted|does not match/.test(error.message)) throw error;
    throw new BridgeDeferredError(
      `bridge mint could not be verified: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await settleOwned(store,
    { ...current, status: 'completed', updatedAt: now() },
    { kind: 'wrap', amountRaw: amount },
  );
}

/**
 * `unwrap`: the ERC-20 is in custody (verified before this runs); the issuer
 * pays native BIG on L1. Reserve and supply are only retired after the L1
 * transaction is confirmed, never on the strength of a local hash alone.
 */
async function executeUnwrap(
  store: Store,
  asset: AssetConfig,
  operation: Operation,
  l1: L1Minter,
  verifyL1Payout: L1PayoutVerifier | undefined,
  now: () => string,
): Promise<void> {
  const amount = BigInt(operation.l1AmountRaw);
  let current = operation;

  if (operation.payoutRef !== undefined) {
    if (!hasUsablePayout(operation)) {
      throw new Error('unusable L1 payout reference: reconcile on chain before requeue');
    }
    if (!verifyL1Payout) {
      throw new Error('L1 payout verification is not configured');
    }
    let confirmed: boolean;
    try {
      confirmed = await verifyL1Payout(operation, asset);
    } catch (error) {
      throw new PayoutPendingError(
        `L1 payout ${operation.payoutRef} could not be verified: ${
          error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!confirmed) {
      throw new PayoutPendingError(`L1 payout ${operation.payoutRef} is not confirmed yet`);
    }
    await settleOwned(store,
      { ...operation, status: 'completed', updatedAt: now() },
      { kind: 'unwrap', amountRaw: amount },
    );
    return;
  }

  const reserve = await reserveFor(store, asset.assetId);
  if (reserve.reserveRaw < amount || reserve.supplyRaw < amount) {
    throw new Error('unwrap would exceed the bridge reserve; refusing to pay out');
  }
  if (!current.payoutAttemptedAt) {
    current = { ...current, payoutAttemptedAt: now(), updatedAt: now() };
    await saveOwned(store, current);
  }
  await renewOrAbort(store, operation);
  const { txHash } = await l1.pay(
    asset.assetId,
    operation.account,
    operation.l1AmountRaw,
    { operationId: operation.id },
  );
  if (!/[A-Za-z0-9]/.test(txHash)) {
    throw new Error('L1 payout returned no usable transaction hash');
  }
  current = { ...current, payoutRef: txHash, updatedAt: now() };
  await persistPayout(store, current, txHash);

  if (!verifyL1Payout) {
    throw new Error('L1 payout verification is not configured');
  }
  let confirmed: boolean;
  try {
    confirmed = await verifyL1Payout(current, asset);
  } catch (error) {
    // The payout is already broadcast; a read outage must not fail the row
    // (which would need a manual requeue and could look like a double pay).
    throw new PayoutPendingError(
      `L1 payout ${txHash} could not be verified: ${
        error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!confirmed) {
    throw new PayoutPendingError(`L1 payout ${txHash} is not confirmed yet`);
  }
  await settleOwned(store,
    { ...current, status: 'completed', updatedAt: now() },
    { kind: 'unwrap', amountRaw: amount },
  );
}

/**
 * `big_buy`: fiat was captured by Stripe (the sale row is the payment
 * evidence) and the issuer pays native BIG from its L1 float. There is no
 * reserve/supply debit; the confirmed L1 output is still required before the
 * operation completes, and a recorded payout is never broadcast twice.
 */
async function executeBigBuy(
  store: Store,
  asset: AssetConfig,
  operation: Operation,
  l1: L1Minter,
  verifyL1Payout: L1PayoutVerifier | undefined,
  now: () => string,
): Promise<void> {
  const amount = BigInt(operation.l1AmountRaw);
  let current = operation;

  if (!verifyL1Payout) {
    throw new Error('L1 payout verification is not configured');
  }
  if (operation.payoutRef !== undefined) {
    if (!hasUsablePayout(operation)) {
      throw new Error('unusable L1 payout reference: reconcile on chain before requeue');
    }
    let confirmed: boolean;
    try {
      confirmed = await verifyL1Payout(operation, asset);
    } catch (error) {
      throw new PayoutPendingError(
        `L1 payout ${operation.payoutRef} could not be verified: ${
          error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!confirmed) throw new PayoutPendingError(`L1 payout ${operation.payoutRef} is not confirmed yet`);
    await settleOwned(store,
      { ...operation, status: 'completed', updatedAt: now() },
      { kind: 'big_buy', amountRaw: amount },
    );
    return;
  }

  if (!current.payoutAttemptedAt) {
    current = { ...current, payoutAttemptedAt: now(), updatedAt: now() };
    await saveOwned(store, current);
  }
  await renewOrAbort(store, operation);
  const { txHash } = await l1.pay(
    asset.assetId,
    operation.account,
    operation.l1AmountRaw,
    { operationId: operation.id },
  );
  if (!/[A-Za-z0-9]/.test(txHash)) {
    throw new Error('L1 payout returned no usable transaction hash');
  }
  current = { ...current, payoutRef: txHash, updatedAt: now() };
  await persistPayout(store, current, txHash);

  let confirmed: boolean;
  try {
    confirmed = await verifyL1Payout(current, asset);
  } catch (error) {
    throw new PayoutPendingError(
      `L1 payout ${txHash} could not be verified: ${
        error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!confirmed) throw new PayoutPendingError(`L1 payout ${txHash} is not confirmed yet`);
  await settleOwned(store,
    { ...current, status: 'completed', updatedAt: now() },
    { kind: 'big_buy', amountRaw: amount },
  );
}

async function executeMint(
  store: Store,
  asset: AssetConfig,
  operation: Operation,
  l1: L1Minter,
  now: () => string,
): Promise<void> {
  const amount = BigInt(operation.l1AmountRaw);
  let current = operation;

  // A requeue after the signer already ran must not mint twice: a recorded
  // payout is persisted before the ledger settles, so its presence means
  // "minted, only the settlement is outstanding".
  if (!hasUsablePayout(current)) {
    // Reserve capacity atomically BEFORE the signer: two workers can otherwise
    // read the same headroom and both mint, and a later DB rejection cannot
    // undo an on-chain mint.
    const reserved = await store.reserveMint(operation.id, asset.assetId, amount, {
      maxSupplyRaw: asset.maxSupplyRaw,
      maxMintRaw: asset.maxMintRaw,
    }, operation.attempts);
    if (reserved === 'claim-lost') throw new ClaimLostError(operation.id);
    if (reserved !== 'reserved') {
      throw new Error('mint would exceed the reserve or the asset cap');
    }
    // Persist an attempt marker before the signer call. If the process dies or
    // the call throws, the outcome is unknown: `requeue` refuses unless the
    // operator forces it, so a local (non-idempotent) signer cannot reissue.
    if (current.issuanceRef !== 'attempted' && !current.issuanceRef) {
      current = { ...current, issuanceRef: 'attempted', updatedAt: now() };
      await saveOwned(store, current);
    }
    if (!current.issuanceRef || current.issuanceRef === 'attempted') {
      await renewOrAbort(store, operation);
      const { txHash } = await l1.issue(
        asset.assetId,
        operation.l1AmountRaw,
        { operationId: operation.id },
      );
      current = { ...current, issuanceRef: txHash, updatedAt: now() };
      await saveOwned(store, current);
    }
    if (!hasUsablePayout(current)) {
      // The signer broadcasts before it can report a hash, so record the attempt
      // first: a crash/timeout between broadcast and persist leaves the outcome
      // unknown and `requeue` must not pay a second time.
      if (!current.payoutAttemptedAt) {
        current = { ...current, payoutAttemptedAt: now(), updatedAt: now() };
        await saveOwned(store, current);
      }
      await renewOrAbort(store, operation);
      const { txHash } = await l1.pay(
        asset.assetId,
        operation.account,
        operation.l1AmountRaw,
        { operationId: operation.id },
      );
      current = { ...current, payoutRef: txHash, updatedAt: now() };
      await persistPayout(store, current, txHash);
    }
  }

  await settleOwned(store,
    { ...current, status: 'completed', updatedAt: now() },
    { kind: 'mint', amountRaw: amount },
  );
}

function requireEvmAddress(value: string, name: string): string {
  const clean = value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(clean)) {
    throw new Error(`${name} must be a 20-byte 0x address`);
  }
  return clean;
}

/**
 * A payout reference must identify a real Ethereum transaction. `hasRecordedPayout`
 * only proves the string is non-blank (`'0x'` and `'pending'` pass it), which is
 * enough for "did the signer report anything?" but not enough to retire supply.
 * A malformed response leaves `payout_attempted_at` set for reconciliation.
 */
function requireEvmTxHash(value: string, source: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${source} returned a malformed Ethereum transaction hash`);
  }
  return value;
}

async function executeRelease(
  store: Store,
  asset: AssetConfig,
  operation: Operation,
  treasury: Treasury,
  verifyPayout: PayoutVerifier | undefined,
  now: () => string,
): Promise<void> {
  const amount = BigInt(operation.l1AmountRaw);

  // A recorded payout must be verified before the ledger is touched. A pending
  // receipt keeps the row queued; a reverted/mismatched one is held for
  // reconciliation. Either way the hash is never cleared, so a retry cannot
  // broadcast a second payout.
  if (operation.payoutRef !== undefined) {
    if (!hasUsablePayout(operation)) {
      throw new Error('unusable Ethereum payout reference: reconcile on chain before requeue');
    }
    await requirePayoutConfirmed(operation, asset, verifyPayout);
    await settleOwned(store,
      { ...operation, status: 'completed', updatedAt: now() },
      { kind: 'release', amountRaw: amount },
    );
    return;
  }

  // A release without a signed-intent destination is exactly the redirect bug:
  // fail closed rather than send to the L1 account or a DB-supplied address.
  if (!operation.destination) {
    throw new Error('release requires a verified destination from a signed intent');
  }
  const destination = requireEvmAddress(operation.destination, 'destination');
  const externalRaw = fromL1Amount(operation.l1AmountRaw, asset.l1Decimals, asset.externalDecimals);

  let current = operation;
  const reserve = await reserveFor(store, asset.assetId);
  if (reserve.supplyRaw < amount) {
    throw new Error('release would exceed the issued supply; refusing to pay out');
  }
  // Same ambiguity as a mint payout: record the attempt before broadcasting so
  // a failed persist cannot be requeued into a second treasury release.
  if (!current.payoutAttemptedAt) {
    current = { ...current, payoutAttemptedAt: now(), updatedAt: now() };
    await saveOwned(store, current);
  }
  await renewOrAbort(store, operation);
  const { txHash } = await treasury.release(
    asset.assetId,
    operation.account,
    destination,
    externalRaw.toString(),
    { operationId: operation.id },
  );
  requireEvmTxHash(txHash, 'treasury');
  current = { ...current, payoutRef: txHash, updatedAt: now() };
  await persistPayout(store, current, txHash);

  // Settlement waits for the transaction to be finalized and to match the
  // approved token/destination/amount. The hash is already durable, so the next
  // pass resumes this check instead of releasing again.
  await requirePayoutConfirmed(current, asset, verifyPayout);

  // Supply and reserve drop by the same L1 amount, preserving the invariant.
  // The holder's pending amount is released only if its balance was debited.
  await settleOwned(store,
    { ...current, status: 'completed', updatedAt: now() },
    { kind: 'release', amountRaw: amount },
  );
}

async function reserveFor(store: Store, assetId: string): Promise<ReserveEntry> {
  return (await store.getReserve(assetId)) ?? {
    assetId,
    reserveRaw: 0n,
    supplyRaw: 0n,
    dustRaw: 0n,
  };
}

/** Explicit requeue: the only way a failed operation may run again. */
export async function requeue(
  store: Store,
  operationId: string,
  now: () => string,
  options: { force?: boolean } = {},
): Promise<Operation> {
  // One conditional write: a stale snapshot from two concurrent retries must not
  // be able to reopen a row that a worker has since claimed (and whose attempts
  // generation and signer markers it would otherwise overwrite).
  const next = await store.requeueOperation(operationId, now(), options.force === true);
  if (next) return next;

  // The write was refused: read the row back to explain why.
  const operation = await store.getOperation(operationId);
  if (!operation) throw new Error(`unknown operation: ${operationId}`);
  if (operation.status !== 'failed') {
    throw new Error(`only failed operations can be requeued (is ${operation.status})`);
  }
  // `attempted` means a mint signer started but did not report an issuance
  // reference. The chain may already hold the issuance, so an ordinary requeue
  // could issue twice; require explicitly reconciled/forced action.
  if (operation.issuanceRef === 'attempted') {
    throw new Error(
      'mint outcome is ambiguous (signer started without an issuance reference); '
        + 'reconcile on chain, then requeue with force',
    );
  }
  // The payout signer (mint payment / treasury release) broadcast without
  // reporting a hash: retrying could move value twice, so require the operator
  // to reconcile the chain first.
  throw new Error(
    'payout outcome is ambiguous (signer started without a payout reference); '
      + 'reconcile on chain, then requeue with force',
  );
}
