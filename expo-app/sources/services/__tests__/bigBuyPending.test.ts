import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('@/storage', () => ({
  device: {
    get: (key: string[]) => store.get(key.join('.')),
    set: (key: string[], value: string) => { store.set(key.join('.'), value); },
    remove: (key: string[]) => { store.delete(key.join('.')); },
  },
}));

import {
  clearPendingBigBuy, loadPendingBigBuy, savePendingBigBuy,
} from '../bigBuyPending';

beforeEach(() => { store.clear(); });

describe('pending BIG purchase storage', () => {
  it('round-trips and expires after a day', () => {
    savePendingBigBuy({ orderId: 'o1', account: 'acct' }, 1_000);
    expect(loadPendingBigBuy(1_500)).toEqual({ orderId: 'o1', account: 'acct', at: 1_000 });
    expect(loadPendingBigBuy(1_000 + 24 * 60 * 60 * 1000 + 1)).toBeNull();
  });

  it('clears only the order id it was asked to clear', () => {
    savePendingBigBuy({ orderId: 'o1', account: 'acct' }, 1_000);
    clearPendingBigBuy('o2');
    expect(loadPendingBigBuy(1_500)).not.toBeNull();
    clearPendingBigBuy('o1');
    expect(loadPendingBigBuy(1_500)).toBeNull();
  });

  it('ignores malformed or old records safely', () => {
    store.set('bigBuy.pendingOrder', '{bad');
    expect(loadPendingBigBuy()).toBeNull();
    store.set('bigBuy.pendingOrder', JSON.stringify({ orderId: 123 }));
    expect(loadPendingBigBuy()).toBeNull();
  });
});
