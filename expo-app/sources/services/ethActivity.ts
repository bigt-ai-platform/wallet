/**
 * Persisted state, pending-transaction reconciliation and one-shot notices for
 * the Ethereum activity watcher.
 *
 * Both `/withdraw` (while the screen is open) and `EthActivityWatcher` (app
 * wide) can finalize the same transaction. The dedupe write and the notice are
 * synchronous, so the first caller wins and the other is a no-op — a user sees
 * exactly one "confirmed"/"failed" message.
 *
 * State is scoped by signing account and chain: switching wallet or network must
 * not make the other account's / chain's history look "new".
 */

import { device } from '@/storage';
import {
  MAX_SEEN, parseEthWatcherState, withdrawalNoticeKind, type EthWatcherState,
} from '@/lib/eth/activity';
import {
  listWithdrawals, applyWithdrawalStatuses,
} from './withdrawLocal';
import {
  pendingOnChain, planPendingResolutions, unresolvedOnChain,
  type PendingResolution, type WithdrawalRecord,
} from '@/lib/withdrawLocal';
import { getMinedNonce, getTransactionReceipt } from './eth';
import type { EthChain } from '@/lib/eth/chains';
import { notifySystemMessage } from './systemMessages';
import i18n from '@/lib/i18n';

/** Per account + chain, so one wallet's history can never seed another's. */
export function ethActivityKey(account: string, chainId: number): string[] {
  return ['notifications', 'eth', account.trim().toLowerCase(), String(chainId)];
}

/** Legacy unscoped key, kept only so an upgrade does not crash on old data. */
export const ETH_ACTIVITY_KEY: string[] = ['notifications', 'eth'];

export function readEthActivityState(account: string, chainId: number): EthWatcherState {
  return parseEthWatcherState(device.get(ethActivityKey(account, chainId)));
}

export function writeEthActivityState(
  account: string,
  chainId: number,
  state: EthWatcherState
): void {
  device.set(ethActivityKey(account, chainId), JSON.stringify(state));
}

/** True once this hash has been announced (or recorded as announced). */
export function wasWithdrawalNotified(account: string, chainId: number, hash: string): boolean {
  return readEthActivityState(account, chainId).notified.includes(hash);
}

/**
 * Records the hash and raises the final notice exactly once (sent, failed, or
 * cancelled for a 0-value cancel replacement). Returns false when another
 * caller already announced it.
 */
export function notifyWithdrawalOnce(
  row: Pick<WithdrawalRecord, 'hash' | 'amount' | 'symbol' | 'kind'>,
  status: 'success' | 'failed',
  account: string,
  chainId: number
): boolean {
  const state = readEthActivityState(account, chainId);
  if (state.notified.includes(row.hash)) return false;
  writeEthActivityState(account, chainId, {
    ...state,
    notified: [...state.notified, row.hash].slice(-MAX_SEEN),
  });
  const hash = `${row.hash.slice(0, 12)}…`;
  switch (withdrawalNoticeKind(row, status)) {
    case 'cancelled':
      // A cancel moves no tokens; "sent 0 USDT" would be a false transfer
      // announcement. Report the user-visible outcome instead.
      notifySystemMessage({
        tone: 'info',
        title: i18n.t('eth.cancelledTitle'),
        body: i18n.t('eth.cancelledBody', { hash }),
      });
      break;
    case 'sent':
      notifySystemMessage({
        tone: 'success',
        title: i18n.t('eth.sentTitle'),
        body: i18n.t('eth.sentBody', { amount: row.amount, symbol: row.symbol, hash }),
      });
      break;
    case 'deposit':
      notifySystemMessage({
        tone: 'success',
        title: i18n.t('eth.depositPaymentConfirmedTitle'),
        body: i18n.t('eth.depositPaymentConfirmedBody', {
          amount: row.amount, symbol: row.symbol, hash,
        }),
      });
      break;
    default:
      notifySystemMessage({
        tone: 'error',
        title: i18n.t('eth.failedTitle'),
        body: i18n.t('eth.failedBody', { hash }),
      });
  }
  return true;
}

export interface ReconcileResult {
  rows: WithdrawalRecord[];
  resolved: PendingResolution[];
}

/**
 * Resolve pending rows for this account/chain by receipt **and** nonce, then
 * persist every status change. Rows whose nonce was consumed but that never
 * mined are dropped/replaced instead of blocking sends forever.
 */
export async function resolveWithdrawalRows(
  rows: readonly WithdrawalRecord[],
  chain: EthChain,
  account: string
): Promise<PendingResolution[]> {
  if (rows.length === 0) return [];
  const receipts = new Map<string, 'success' | 'failed' | null>();
  for (const row of rows) {
    try {
      const receipt = await getTransactionReceipt(row.hash, chain);
      receipts.set(
        row.hash,
        receipt && receipt.status !== 'pending' ? receipt.status : null
      );
    } catch {
      // A failed read is "unknown", never "no receipt" — leave this row pending.
    }
  }
  let minedNonce: bigint | null = null;
  try {
    minedNonce = await getMinedNonce(account, chain);
  } catch {
    // Without the mined nonce only receipt-based resolutions are safe.
  }
  return planPendingResolutions(rows, minedNonce, receipts);
}

/** Reconciles everything currently pending for this account/chain. */
export async function reconcileWithdrawals(
  chain: EthChain,
  account: string
): Promise<ReconcileResult> {
  if (!account) return { rows: listWithdrawals(), resolved: [] };
  const pending = unresolvedOnChain(listWithdrawals(), chain.chainId, account);
  if (pending.length === 0) return { rows: listWithdrawals(), resolved: [] };
  const resolved = await resolveWithdrawalRows(pending, chain, account);
  if (resolved.length === 0) return { rows: listWithdrawals(), resolved };
  return { rows: applyWithdrawalStatuses(resolved), resolved };
}
