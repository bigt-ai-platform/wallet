import { describe, expect, it } from 'vitest';
import {
  depositKey, emptyEthWatcherState, parseEthWatcherState, planDepositNotices,
  planWithdrawalNotices, withdrawalNoticeKind,
} from '../activity';
import type { DepositRow } from '@/services/eth';

const row = (hash: string, amount = 1n, symbol = 'USDT', blockNumber = 1): DepositRow => ({
  kind: 'token', hash, blockNumber, symbol, decimals: 6, amount, from: '0xabc',
});

describe('Ethereum activity watcher planning', () => {
  it('seeds the first successful scan without notifying the past', () => {
    const plan = planDepositNotices(emptyEthWatcherState(), [row('0xaa'), row('0xbb')]);
    expect(plan.notices).toEqual([]);
    expect(plan.state.seeded).toBe(true);
    expect(plan.state.seen).toEqual([depositKey(row('0xaa')), depositKey(row('0xbb'))]);
  });

  it('never seeds from an incomplete scan (a failed first scan must not replay history)', () => {
    const state = emptyEthWatcherState();
    const plan = planDepositNotices(state, [], { complete: false });
    expect(plan.notices).toEqual([]);
    expect(plan.state).toBe(state);
    // Only once a complete scan arrives does the baseline get recorded.
    const seeded = planDepositNotices(plan.state, [row('0xaa')], { complete: true });
    expect(seeded.state.seeded).toBe(true);
    expect(seeded.notices).toEqual([]);
  });

  it('announces only new deposits and caps the notices per tick', () => {
    let state = planDepositNotices(emptyEthWatcherState(), [row('0xold')]).state;
    const fresh = Array.from({ length: 8 }, (_, i) => row(`0x0${i}`, 1n, 'USDT', 2));
    const plan = planDepositNotices(state, [row('0xold'), ...fresh]);
    expect(plan.notices).toHaveLength(5);
    expect(plan.notices.map((r) => r.hash)).toEqual(['0x00', '0x01', '0x02', '0x03', '0x04']);
    // The silent tail is marked seen, so a later tick cannot flood either.
    const again = planDepositNotices(plan.state, [row('0xold'), ...fresh]);
    expect(again.notices).toEqual([]);
  });

  it('does not replay old deposits when the seen list is trimmed past 300 rows', () => {
    const history = Array.from({ length: 400 }, (_, i) => row(`0xh${i}`, 1n, 'USDT', i + 1));
    const seeded = planDepositNotices(emptyEthWatcherState(), history);
    expect(seeded.notices).toEqual([]);
    expect(seeded.state.watermark).toBe(400);
    expect(seeded.state.nativeWatermark).toBe(0);
    // The oldest keys were trimmed (MAX_SEEN), but the watermark still marks
    // them as history on the next tick.
    const second = planDepositNotices(seeded.state, history);
    expect(second.notices).toEqual([]);
    // A deposit above the baseline is announced exactly once.
    const newer = [...history, row('0xnew', 1n, 'USDT', 401)];
    const third = planDepositNotices(second.state, newer);
    expect(third.notices.map((r) => r.hash)).toEqual(['0xnew']);
    expect(planDepositNotices(third.state, newer).notices).toEqual([]);
  });

  it('keeps separate baselines so a lagging index cannot hide a late native deposit', () => {
    const nativeRow = (hash: string, blockNumber: number) => ({
      ...row(hash, 1n, 'ETH', blockNumber),
      kind: 'native' as const,
    });
    const seeded = planDepositNotices(emptyEthWatcherState(), [
      row('0xt', 1n, 'USDT', 400),
      nativeRow('0xn1', 100),
    ]);
    expect(seeded.notices).toEqual([]);
    // The token scan reached 400, but the native index only reported block 100.
    expect(seeded.state.watermark).toBe(400);
    expect(seeded.state.nativeWatermark).toBe(100);

    // A native deposit at block 200 arrives late: above the native baseline,
    // below the token baseline. It is new, not history.
    const plan = planDepositNotices(seeded.state, [
      row('0xt', 1n, 'USDT', 400),
      nativeRow('0xn1', 100),
      nativeRow('0xn2', 200),
    ]);
    expect(plan.notices.map((r) => r.hash)).toEqual(['0xn2']);

    // A token row under the token baseline is still suppressed (the trimmed key
    // must not replay), and the native baseline did not move with it.
    const old = planDepositNotices(plan.state, [
      row('0xold', 1n, 'USDT', 300),
      nativeRow('0xn2', 200),
    ]);
    expect(old.notices).toEqual([]);
    expect(old.state.watermark).toBe(400);
    expect(old.state.nativeWatermark).toBe(200);
  });

  it('treats two transfers in one transaction as distinct deposits', () => {
    const plan = planDepositNotices(emptyEthWatcherState(), [row('0xaa', 1n), row('0xaa', 2n)]);
    expect(plan.state.seen).toHaveLength(2);
  });

  it('announces a withdrawal final state exactly once', () => {
    const first = planWithdrawalNotices(emptyEthWatcherState(), [
      { hash: '0xaa', status: 'success' },
      { hash: '0xbb', status: 'failed' },
      { hash: '0xcc', status: 'pending' },
    ]);
    expect(first.notices.map((n) => n.hash)).toEqual(['0xaa', '0xbb']);
    const second = planWithdrawalNotices(first.state, [{ hash: '0xaa', status: 'success' }]);
    expect(second.notices).toEqual([]);
  });

  it('announces a confirmed cancel as cancelled, never as a zero transfer', () => {
    expect(withdrawalNoticeKind({ kind: 'cancel' }, 'success')).toBe('cancelled');
    expect(withdrawalNoticeKind({ kind: 'transfer' }, 'success')).toBe('sent');
    expect(withdrawalNoticeKind({ kind: 'deposit' }, 'success')).toBe('deposit');
    expect(withdrawalNoticeKind({}, 'success')).toBe('sent');
    expect(withdrawalNoticeKind({ kind: 'cancel' }, 'failed')).toBe('failed');
  });

  it('parses persisted state defensively', () => {
    expect(parseEthWatcherState(undefined)).toEqual(emptyEthWatcherState());
    expect(parseEthWatcherState('not json')).toEqual(emptyEthWatcherState());
    expect(parseEthWatcherState(JSON.stringify({
      seen: ['a', 3], notified: ['w'], seeded: true,
    }))).toEqual({
      seen: ['a'], notified: ['w'], seeded: true, watermark: 0, nativeWatermark: 0,
    });
  });

  it('migrates a legacy shared watermark to the native baseline', () => {
    // State written before per-source baselines used one watermark for both.
    expect(parseEthWatcherState(JSON.stringify({
      seen: [], notified: [], seeded: true, watermark: 400,
    }))).toMatchObject({ watermark: 400, nativeWatermark: 400 });
    // A state that already carries the field keeps its native baseline.
    expect(parseEthWatcherState(JSON.stringify({
      seen: [], notified: [], seeded: true, watermark: 400, nativeWatermark: 0,
    }))).toMatchObject({ watermark: 400, nativeWatermark: 0 });
  });
});
