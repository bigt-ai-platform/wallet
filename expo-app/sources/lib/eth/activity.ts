/**
 * Pure planning for the app-wide Ethereum activity watcher.
 *
 * The component that polls the RPC is thin; these functions decide what to
 * announce so the rules (seed once, dedupe, cap per tick) are unit-testable
 * without timers or a chain. Mirrors `IncomingPaymentWatcher`'s baseline rules
 * for L0 payments.
 */

import type { DepositRow } from '@/services/eth';
import type { WithdrawalRecord, WithdrawalStatus } from '../withdrawLocal';

export const MAX_SEEN = 300;
export const MAX_NOTICES = 5;

export interface EthWatcherState {
  /** Deposits already reported (or present when the watcher first ran). */
  seen: string[];
  /** Withdrawal hashes already announced. */
  notified: string[];
  /** False until the first successful deposit scan baselines the wallet. */
  seeded: boolean;
  /**
   * Highest block included in a baseline scan. Rows at/below it are history
   * even after `seen` is trimmed, so a wallet with more deposits than
   * {@link MAX_SEEN} cannot replay its oldest rows on the next tick.
   *
   * This is the **token** baseline: ERC-20 scans are contiguous up to the RPC
   * head. Native deposits come from an address index that may lag, so they get
   * their own baseline — a native deposit the index reports late sits below the
   * token head and would otherwise be silently treated as history.
   */
  watermark?: number;
  /** Highest block of the native (address index) baseline. */
  nativeWatermark?: number;
}

export function emptyEthWatcherState(): EthWatcherState {
  return { seen: [], notified: [], seeded: false, watermark: 0, nativeWatermark: 0 };
}

export function parseEthWatcherState(raw: string | undefined): EthWatcherState {
  if (!raw) return emptyEthWatcherState();
  try {
    const parsed = JSON.parse(raw) as Partial<EthWatcherState>;
    const number = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    const watermark = number(parsed.watermark) ?? 0;
    return {
      seen: Array.isArray(parsed.seen)
        ? parsed.seen.filter((key): key is string => typeof key === 'string')
        : [],
      notified: Array.isArray(parsed.notified)
        ? parsed.notified.filter((key): key is string => typeof key === 'string')
        : [],
      seeded: parsed.seeded === true,
      watermark,
      // State written before this field existed used one shared baseline; keep
      // suppressing the old native rows until a complete scan rewrites it.
      nativeWatermark:
        number(parsed.nativeWatermark)
        ?? (parsed.seeded === true ? watermark : 0),
    };
  } catch {
    return emptyEthWatcherState();
  }
}

/** Stable identity of one deposit row (a tx can carry several transfers). */
export function depositKey(row: Pick<DepositRow, 'hash' | 'kind' | 'symbol' | 'amount'>): string {
  return `${row.hash}:${row.kind}:${row.symbol}:${row.amount.toString()}`;
}

export interface DepositPlan {
  notices: DepositRow[];
  state: EthWatcherState;
}

export interface DepositPlanOptions {
  maxNotices?: number;
  /**
   * False when any history source failed. A partial scan must never become the
   * baseline: seeding from an empty scan would announce the wallet's whole
   * 50k-block history as new deposits on the next successful tick.
   */
  complete?: boolean;
}

/**
 * First **complete** scan only records a baseline (no notices for the wallet's
 * existing history). Later scans announce at most `maxNotices`; the rest are
 * recorded silently so a long offline period cannot flood the banner.
 */
export function planDepositNotices(
  state: EthWatcherState,
  rows: readonly DepositRow[],
  options: number | DepositPlanOptions = MAX_NOTICES
): DepositPlan {
  const opts = typeof options === 'number' ? { maxNotices: options } : options;
  const maxNotices = opts.maxNotices ?? MAX_NOTICES;
  const complete = opts.complete ?? true;
  const seen = new Set(state.seen);
  const watermark = state.watermark ?? 0;
  const nativeWatermark = state.nativeWatermark ?? 0;
  // Only a complete scan may raise the baseline: a partial scan can be missing
  // a chunk, and a watermark above that missing deposit would hide it forever.
  const highestOf = (kind: DepositRow['kind'], current: number): number =>
    complete
      ? rows.reduce(
        (max, row) =>
          row.kind === kind && Number.isFinite(row.blockNumber) && row.blockNumber > max
            ? row.blockNumber
            : max,
        current
      )
      : current;
  const highest = highestOf('token', watermark);
  const highestNative = highestOf('native', nativeWatermark);
  if (!state.seeded) {
    if (!complete) return { notices: [], state };
    for (const row of rows) seen.add(depositKey(row));
    return {
      notices: [],
      state: {
        ...state,
        seen: trim([...seen]),
        seeded: true,
        watermark: highest,
        nativeWatermark: highestNative,
      },
    };
  }
  // At/below the baseline block is history even when the key fell out of the
  // trimmed `seen` list (the old trim kept the wrong end of a newest-first scan).
  // Each source uses its own baseline: a lagging address index can report an
  // older native transfer after the token scan has already passed its block.
  const baselineFor = (row: DepositRow) => (row.kind === 'native' ? nativeWatermark : watermark);
  const fresh = rows.filter((row) => {
    if (seen.has(depositKey(row))) return false;
    const baseline = baselineFor(row);
    return !(baseline > 0 && row.blockNumber <= baseline);
  });
  const notices = fresh.slice(0, Math.max(0, maxNotices));
  for (const row of fresh) seen.add(depositKey(row));
  return {
    notices,
    state: {
      ...state,
      seen: trim([...seen]),
      seeded: true,
      watermark: highest,
      nativeWatermark: highestNative,
    },
  };
}

/**
 * What a finalized withdrawal row should announce. A cancel moves no tokens, so
 * announcing "{{amount}} sent" (usually "0 USDT") would describe a transfer
 * that never happened.
 */
export type WithdrawalNoticeKind = 'sent' | 'failed' | 'cancelled' | 'deposit';

export function withdrawalNoticeKind(
  row: Pick<WithdrawalRecord, 'kind'>,
  status: 'success' | 'failed'
): WithdrawalNoticeKind {
  if (status === 'failed') return 'failed';
  if (row.kind === 'cancel') return 'cancelled';
  return row.kind === 'deposit' ? 'deposit' : 'sent';
}

export interface ResolvedWithdrawal {
  hash: string;
  status: WithdrawalStatus;
}

export interface WithdrawalPlan {
  notices: ResolvedWithdrawal[];
  state: EthWatcherState;
}

/** Announce each withdrawal's final state exactly once. */
export function planWithdrawalNotices(
  state: EthWatcherState,
  resolved: readonly ResolvedWithdrawal[],
  maxNotices = MAX_NOTICES
): WithdrawalPlan {
  const notified = new Set(state.notified);
  const fresh = resolved.filter(
    (entry) => (entry.status === 'success' || entry.status === 'failed') && !notified.has(entry.hash)
  );
  const notices = fresh.slice(0, Math.max(0, maxNotices));
  for (const entry of fresh) notified.add(entry.hash);
  return {
    notices,
    state: { ...state, notified: trim([...notified]) },
  };
}

function trim(list: string[]): string[] {
  return list.slice(-MAX_SEEN);
}
