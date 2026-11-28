import { describe, it, expect } from 'vitest';
import { mergeSwaps } from '../p2pSwapMerge';

type Swap = { swapId: string; seq?: number; dispute?: string; status?: string };

describe('mergeSwaps', () => {
  it('keeps the newer state when an older response arrives late', () => {
    // The disputed copy (seq 4) is already on screen; a late response still
    // carries seq 3 without the dispute. It must not win.
    const shown: Swap[] = [{ swapId: 'swap-a', seq: 4, status: 'PAYMENT_PENDING', dispute: 'OPEN' }];
    const late: Swap[] = [{ swapId: 'swap-a', seq: 3, status: 'PAYMENT_PENDING' }];
    expect(mergeSwaps(shown, late)).toEqual(shown);
  });

  it('accepts a newer state even if it is the incoming one', () => {
    const shown: Swap[] = [{ swapId: 'swap-a', seq: 3, status: 'PAYMENT_PENDING' }];
    const fresh: Swap[] = [{ swapId: 'swap-a', seq: 4, status: 'PAYMENT_PENDING', dispute: 'RESOLVED' }];
    expect(mergeSwaps(shown, fresh)).toEqual(fresh);
  });

  it('takes membership and order from the incoming list', () => {
    const shown: Swap[] = [
      { swapId: 'swap-gone', seq: 2 },
      { swapId: 'swap-a', seq: 5 },
    ];
    const fresh: Swap[] = [
      { swapId: 'swap-b', seq: 1 },
      { swapId: 'swap-a', seq: 5 },
    ];
    expect(mergeSwaps(shown, fresh).map((s) => s.swapId)).toEqual(['swap-b', 'swap-a']);
  });

  it('falls back to the incoming copy when either seq is missing', () => {
    const shown: Swap[] = [{ swapId: 'swap-a', dispute: 'OPEN' }];
    const fresh: Swap[] = [{ swapId: 'swap-a', status: 'PAYMENT_PENDING' }];
    expect(mergeSwaps(shown, fresh)).toEqual(fresh);
  });

  it('leaves an unrelated swap untouched', () => {
    const shown: Swap[] = [{ swapId: 'swap-a', seq: 9, dispute: 'OPEN' }];
    const fresh: Swap[] = [{ swapId: 'swap-b', seq: 1 }];
    expect(mergeSwaps(shown, fresh)).toEqual(fresh);
  });

  it('lets a superseded response advance a displayed swap', () => {
    // A later poll started and failed; the earlier response is the only one
    // carrying the dispute. Its content must still land.
    const shown: Swap[] = [{ swapId: 'swap-a', seq: 3, status: 'PAYMENT_PENDING' }];
    const earlier: Swap[] = [{ swapId: 'swap-a', seq: 4, status: 'PAYMENT_PENDING', dispute: 'OPEN' }];
    const merged = mergeSwaps(shown, earlier, { replaceMembership: false });
    expect(merged).toEqual(earlier);
  });

  it('never removes or reorders rows for a superseded response', () => {
    const shown: Swap[] = [
      { swapId: 'swap-a', seq: 5 },
      { swapId: 'swap-b', seq: 2 },
    ];
    const earlier: Swap[] = [{ swapId: 'swap-a', seq: 4 }];
    expect(mergeSwaps(shown, earlier, { replaceMembership: false }).map((s) => s.swapId)).toEqual([
      'swap-a',
      'swap-b',
    ]);
  });

  it('shows a swap that appeared in a superseded response', () => {
    const shown: Swap[] = [{ swapId: 'swap-a', seq: 5 }];
    const earlier: Swap[] = [
      { swapId: 'swap-a', seq: 5 },
      { swapId: 'swap-c', seq: 1 },
    ];
    expect(mergeSwaps(shown, earlier, { replaceMembership: false }).map((s) => s.swapId)).toEqual([
      'swap-a',
      'swap-c',
    ]);
  });
});
