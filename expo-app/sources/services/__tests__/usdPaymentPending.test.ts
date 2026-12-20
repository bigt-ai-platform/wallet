import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  return { store };
});

vi.mock('@/storage', () => ({
  device: {
    get: (key: string[]) => mocks.store.get(key.join('.')),
    set: (key: string[], value: string) => { mocks.store.set(key.join('.'), value); },
    remove: (key: string[]) => { mocks.store.delete(key.join('.')); },
  },
}));

import {
  clearPendingUsdPayment, loadPendingUsdPayment, savePendingUsdPayment,
} from '../usdPaymentPending';

beforeEach(() => {
  mocks.store.clear();
});

describe('pending USD payment storage', () => {
  it('remembers the intent for the same device and expires old records', () => {
    const record = savePendingUsdPayment({ intentId: 'pay-1', account: 'acct-1' }, 1_000);
    expect(record).toEqual({ intentId: 'pay-1', account: 'acct-1', at: 1_000 });
    expect(loadPendingUsdPayment(1_000 + 60_000)).toEqual(record);
    expect(loadPendingUsdPayment(1_000 + 24 * 60 * 60 * 1000 + 1)).toBeNull();
  });

  it('ignores malformed stored values instead of trusting them', () => {
    for (const raw of [
      'not json',
      'null',
      '{}',
      JSON.stringify({ intentId: '', account: 'a', at: 1 }),
      JSON.stringify({ intentId: 'p', account: 'a', at: 'now' }),
      JSON.stringify({ intentId: 'p', account: 'a', at: 0 }),
    ]) {
      mocks.store.set('usd.pendingPayment', raw);
      expect(loadPendingUsdPayment(10)).toBeNull();
    }
  });

  it('clears only the intent it is asked to clear', () => {
    savePendingUsdPayment({ intentId: 'pay-new', account: 'acct-1' }, 10);
    clearPendingUsdPayment('pay-old');
    expect(loadPendingUsdPayment(20)?.intentId).toBe('pay-new');

    clearPendingUsdPayment('pay-new');
    expect(loadPendingUsdPayment(20)).toBeNull();
  });

  it('clears unconditionally when no id is supplied', () => {
    savePendingUsdPayment({ intentId: 'pay-1', account: 'acct-1' }, 10);
    clearPendingUsdPayment();
    expect(loadPendingUsdPayment(20)).toBeNull();
  });
});
