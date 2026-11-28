import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock('@/storage', () => ({
  device: {
    get: (key: string[]) => mocks.store.get(key.join('.')),
    set: (key: string[], value: string) => { mocks.store.set(key.join('.'), value); },
    remove: (key: string[]) => { mocks.store.delete(key.join('.')); },
  },
}));

import {
  clearEscrowFunding,
  escrowHistoryLookup,
  loadEscrowFunding,
  resolveEscrowFunding,
  saveEscrowFunding,
} from '../p2pEscrowFunding';

const DID_A = 'did:pq:wallet-a';
const DID_B = 'did:pq:wallet-b';

beforeEach(() => {
  mocks.store.clear();
});

describe('P2P escrow funding attempts', () => {
  it('keeps an attempt scoped to its wallet and swap', () => {
    const record = {
      walletDid: DID_A,
      swapId: 'swap-1',
      txHash: '0xaa',
      escrowAddress: 'escrow-a',
      tokenId: 'bc',
      amountRaw: '1000',
    };
    saveEscrowFunding(record);
    expect(loadEscrowFunding(DID_A, 'swap-1')).toMatchObject(record);
    expect(loadEscrowFunding(DID_B, 'swap-1')).toBeNull();
    expect(loadEscrowFunding(DID_A, 'swap-2')).toBeNull();

    // Replacing the same attempt does not duplicate it, and clearing one swap
    // leaves another wallet's record alone.
    saveEscrowFunding({ ...record, txHash: '0xbb' });
    saveEscrowFunding({ ...record, walletDid: DID_B, txHash: '0xcc' });
    clearEscrowFunding(DID_A, 'swap-1');
    expect(loadEscrowFunding(DID_A, 'swap-1')).toBeNull();
    expect(loadEscrowFunding(DID_B, 'swap-1')?.txHash).toBe('0xcc');
  });

  it('never reads an unavailable history response as "nothing was sent"', () => {
    expect(escrowHistoryLookup(null, 'bc', 100n)).toMatchObject({ state: 'unavailable' });
    expect(escrowHistoryLookup({ success: false, error: 'rpc down' }, 'bc', 100n))
      .toMatchObject({ state: 'unavailable', error: 'rpc down' });
    expect(escrowHistoryLookup({ success: true, data: [] }, 'bc', 100n))
      .toEqual({ state: 'none' });

    const rows = [
      { hashHex: '0xspent', spent: true, value: '200', tokenId: 'bc' },
      { hashHex: '0xwrong', value: '200', tokenId: 'usdt' },
      { hashHex: '0xsmall', value: '99', tokenId: 'bc' },
      // A pending output is a broadcast, not an absence: resuming it prevents
      // a second payment while the first is still in the mempool.
      { hashHex: '0xunconfirmed', confirmed: false, value: '200', tokenId: 'bc' },
      { hashHex: '0xgood', value: '100', tokenId: 'bc' },
    ];
    expect(escrowHistoryLookup({ success: true, data: rows }, 'bc', 100n))
      .toEqual({ state: 'found', txHash: '0xunconfirmed' });
  });

  it('resumes a timed-out broadcast instead of sending a second payment', () => {
    let broadcasts = 0;

    // First tap: history is readable and empty → one broadcast.
    const first = resolveEscrowFunding(null, { state: 'none' });
    expect(first).toEqual({ action: 'send' });
    broadcasts += 1;
    saveEscrowFunding({
      walletDid: DID_A, swapId: 'swap-1', txHash: '0xfirst', escrowAddress: 'escrow-a',
      tokenId: 'bc', amountRaw: '1000',
    });

    // The confirmation poll times out. Reload + retry (history now unreachable):
    // the persisted hash is authoritative, so the retry only resumes it.
    const retry = resolveEscrowFunding(
      loadEscrowFunding(DID_A, 'swap-1'),
      { state: 'unavailable', error: 'rpc down' },
    );
    expect(retry).toEqual({ action: 'resume', txHash: '0xfirst' });
    expect(broadcasts).toBe(1);
  });

  it('never retries a legacy attempt that has no signed transaction hash', () => {
    saveEscrowFunding({
      walletDid: DID_A, swapId: 'swap-1', txHash: '', escrowAddress: 'escrow-a',
      tokenId: 'bc', amountRaw: '1000',
    });
    // An unavailable history is a refusal (as before)...
    expect(resolveEscrowFunding(
      loadEscrowFunding(DID_A, 'swap-1'),
      { state: 'unavailable', error: 'rpc down' },
    )).toEqual({ action: 'refuse', error: 'rpc down' });

    // ...and so is an empty one: without the signed hash there is no proof that
    // the earlier attempt was never broadcast, so a retry could pay twice.
    const empty = resolveEscrowFunding(
      loadEscrowFunding(DID_A, 'swap-1'),
      { state: 'none' },
    );
    expect(empty.action).toBe('refuse');
    expect(empty).toMatchObject({ error: expect.stringMatching(/no transaction hash/) });

    // A matching on-chain row is still safe to resume.
    expect(resolveEscrowFunding(
      loadEscrowFunding(DID_A, 'swap-1'),
      { state: 'found', txHash: '0xlegacy' },
    )).toEqual({ action: 'resume', txHash: '0xlegacy' });

    // With no attempt at all, a verified empty history may send.
    expect(resolveEscrowFunding(null, { state: 'none' })).toEqual({ action: 'send' });
  });
});
