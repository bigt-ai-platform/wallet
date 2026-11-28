import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ASSETS } from '../src/config.js';
import type { Operation } from '../src/domain.js';
import { MemoryStore } from '../src/store.js';
import { requeue, runOnce, type ExecutorOptions } from '../src/executor.js';

/** A canonical Ethereum payout hash for recovered external operations. */
const EVM_PAYOUT = `0x${'a1'.repeat(32)}`;

let store: MemoryStore;
let tick = 0;
let issue: ReturnType<typeof vi.fn>;
let pay: ReturnType<typeof vi.fn>;
let release: ReturnType<typeof vi.fn>;
let transfer: ReturnType<typeof vi.fn>;

const options = (): ExecutorOptions => ({
  store,
  assets: DEFAULT_ASSETS,
  l1: { issue, pay },
  treasury: { release },
  transfers: { transfer },
  verifyDeposit: async () => true,
  verifyRedemption: async () => true,
  verifyPayout: async () => 'confirmed',
  now: () => `2026-01-01T00:00:0${tick++}.000Z`,
});

const op = (over: Partial<Operation> = {}): Operation => ({
  id: 'op1',
  kind: 'deposit',
  assetId: 'hkd',
  account: 'w1',
  amountRaw: '1000',
  l1AmountRaw: '1000',
  status: 'pending',
  ref: { chain: 'ethereum', txHash: '0xabc', logIndex: 0 },
  destination: '0x2222222222222222222222222222222222222222',
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

beforeEach(() => {
  store = new MemoryStore();
  tick = 0;
  issue = vi.fn(async () => ({ txHash: '0xissue' }));
  pay = vi.fn(async () => ({ txHash: '0xmint' }));
  release = vi.fn(async () => ({ txHash: `0x${'a1'.repeat(32)}` }));
  transfer = vi.fn(async () => ({ txHash: `0x${'b2'.repeat(32)}` }));
});

describe('mint execution', () => {
  it('retains a late payout hash without reviving the expired claim', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());
    pay.mockImplementation(async () => {
      const future = new Date(Date.now() + 600_000).toISOString();
      await store.recoverStaleClaims(future, future);
      return { txHash: 'paid-after-recovery' };
    });
    expect((await runOnce(options())).failed).toBe(1);
    expect(await store.getOperation('op1')).toMatchObject({ status: 'failed', payoutRef: 'paid-after-recovery' });
    expect(await store.unresolvedFailures()).toBe(1);
    await requeue(store, 'op1', () => new Date().toISOString());
    expect((await runOnce(options())).completed).toBe(1);
    expect(pay).toHaveBeenCalledTimes(1);
    expect(await store.unresolvedFailures()).toBe(0);
  });
  it('cannot overwrite the next worker’s generation after a slow verifier resumes', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const paused = new Promise<void>((r) => { resume = r; });
    const first = runOnce({ ...options(), verifyDeposit: async () => { enter(); await paused; return true; } });
    await entered;
    const future = new Date(Date.now() + 600_000).toISOString();
    await store.recoverStaleClaims(future, future);
    const second = runOnce(options());
    expect((await second).completed).toBe(1);
    resume();
    expect((await first).skipped).toBe(1);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(pay).toHaveBeenCalledTimes(1);
    expect(await store.getOperation('op1')).toMatchObject({ status: 'completed', attempts: 2 });
  });
  it('mints against the reserve, then credits supply and the holder', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());

    const result = await runOnce(options());
    expect(result).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect(issue).toHaveBeenCalledWith('hkd', '1000', { operationId: 'op1' });
    expect(pay).toHaveBeenCalledWith('hkd', 'w1', '1000', { operationId: 'op1' });

    const reserve = await store.getReserve('hkd');
    expect(reserve?.supplyRaw).toBe(1000n);
    const balance = await store.getHolderBalance('hkd', 'w1');
    expect(balance?.availableRaw).toBe(1000n);
    expect((await store.getOperation('op1'))?.status).toBe('completed');
  });

  it('re-checks the invariant at execution time and fails an over-mint', async () => {
    // The HTTP check passed on an older snapshot; the reserve has since shrunk.
    await store.putReserve({ assetId: 'hkd', reserveRaw: 500n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());

    const result = await runOnce(options());
    expect(result.failed).toBe(1);
    expect(issue).not.toHaveBeenCalled();
    const failed = await store.getOperation('op1');
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('reserve');
  });

  it('fails the operation when the signer errors, and does not credit anything', async () => {
    issue.mockRejectedValueOnce(new Error('hsm unavailable'));
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());

    const result = await runOnce(options());
    expect(result.failed).toBe(1);
    expect((await store.getReserve('hkd'))?.supplyRaw).toBe(0n);
    expect((await store.getOperation('op1'))?.error).toBe('hsm unavailable');
    // The signer started without a reference: the outcome is ambiguous.
    expect((await store.getOperation('op1'))?.issuanceRef).toBe('attempted');
  });

  it('keeps capacity and refuses an ordinary requeue after an ambiguous issuance', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    issue.mockRejectedValueOnce(new Error('hsm down'));
    await store.saveOperation(op({ id: 'op1', amountRaw: '1000', l1AmountRaw: '1000' }));

    expect((await runOnce(options())).failed).toBe(1);
    // The reservation is retained: a concurrent mint of the same capacity must fail.
    await store.saveOperation(op({
      id: 'op2',
      ref: { chain: 'ethereum', txHash: '0xdef', logIndex: 0 },
      amountRaw: '1000',
      l1AmountRaw: '1000',
    }));
    expect((await runOnce(options())).failed).toBe(1);
    expect(issue).toHaveBeenCalledTimes(1);
    expect((await store.getOperation('op2'))?.error).toContain('reserve');
    expect((await store.getReserve('hkd'))?.supplyRaw).toBe(0n);

    // An ordinary requeue must not risk a second issuance.
    await expect(requeue(store, 'op1', () => '2026-01-04T00:00:00.000Z'))
      .rejects.toThrow(/ambiguous/);

    // An explicitly reconciled/forced retry reuses the slot and settles.
    await requeue(store, 'op1', () => '2026-01-04T00:00:00.000Z', { force: true });
    const retried = await runOnce(options());
    expect(retried.completed).toBe(1);
    expect((await store.getReserve('hkd'))?.supplyRaw).toBe(1000n);
  });

  it('refuses an ordinary requeue when the payout signer started without a reference', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    // The local signer broadcasts before it can return a hash, so a timeout
    // leaves the payment's outcome unknown.
    pay.mockRejectedValueOnce(new Error('timeout after broadcast'));
    await store.saveOperation(op());

    expect((await runOnce(options())).failed).toBe(1);
    const failed = await store.getOperation('op1');
    expect(failed?.payoutAttemptedAt).toBeTruthy();
    expect(failed?.payoutRef).toBeUndefined();

    // A second payment must not be broadcast automatically.
    await expect(requeue(store, 'op1', () => '2026-01-04T00:00:00.000Z'))
      .rejects.toThrow(/payout outcome is ambiguous/);
    expect(pay).toHaveBeenCalledTimes(1);

    // Reconcile on chain, then an explicit forced retry may pay again.
    await requeue(store, 'op1', () => '2026-01-04T00:00:00.000Z', { force: true });
    expect((await runOnce(options())).completed).toBe(1);
    expect(pay).toHaveBeenCalledTimes(2);
    expect((await store.getReserve('hkd'))?.supplyRaw).toBe(1000n);
  });

  it('never credits an unusable payout receipt', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    // A signer that reports punctuation instead of a hash: the receipt is not
    // evidence, so it must not complete the operation or touch the ledger.
    pay.mockResolvedValueOnce({ txHash: '---' });
    await store.saveOperation(op());

    expect(await runOnce(options())).toEqual({ completed: 0, failed: 1, skipped: 0 });
    const failed = await store.getOperation('op1');
    expect(failed?.status).toBe('failed');
    expect(failed?.payoutRef).toBeUndefined();
    expect(failed?.payoutAttemptedAt).toBeTruthy();
    expect(failed?.error).toMatch(/could not record payout/);

    // No supply and no holder credit: the only allowed next step is review.
    expect((await store.getReserve('hkd'))?.supplyRaw).toBe(0n);
    expect((await store.getHolderBalance('hkd', 'w1'))?.availableRaw ?? 0n).toBe(0n);
    await expect(requeue(store, 'op1', () => '2026-01-04T00:00:00.000Z'))
      .rejects.toThrow(/payout outcome is ambiguous/);
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it('refuses a deposit the chain does not confirm at finality', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());

    const result = await runOnce({ ...options(), verifyDeposit: async () => false });
    expect(result.failed).toBe(1);
    expect(issue).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('finality');
  });

  it('fails closed when deposit verification is not configured', async () => {
    const { verifyDeposit: _omit, ...withoutVerifier } = options();
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());

    const result = await runOnce(withoutVerifier);
    expect(result.failed).toBe(1);
    expect(issue).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('not configured');
  });

  it('fails closed when a deposit has no chain reference', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ ref: undefined }));

    const result = await runOnce(options());
    expect(result.failed).toBe(1);
    expect((await store.getOperation('op1'))?.error).toContain('no chain reference');
  });

  it('never re-processes a completed operation', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ status: 'completed' }));
    expect(await runOnce(options())).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect(issue).not.toHaveBeenCalled();
  });

  it('stops before signing when another worker reclaimed the claim', async () => {
    // The row is claimed, but the lease check fails: a recovered worker owns it.
    class LostLeaseStore extends MemoryStore {
      async renewClaim(): Promise<boolean> {
        return false;
      }
    }
    const lost = new LostLeaseStore();
    await lost.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await lost.saveOperation(op());

    const result = await runOnce({ ...options(), store: lost });
    expect(result).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect(issue).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    // Left to its real owner: not failed, not partially written.
    const row = await lost.getOperation('op1');
    expect(row?.status).toBe('processing');
    expect(row?.issuanceRef).toBeUndefined();
    expect(row?.payoutAttemptedAt).toBeUndefined();
  });

  it('settles a recorded mint payout even when every signer is disabled', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    // Recovered after the payment was broadcast and its hash persisted.
    await store.saveOperation(op({ payoutRef: '0xpaid', payoutAttemptedAt: 't' }));
    const { verifyDeposit: _noVerify, transfers: _noTransfers, ...rest } = options();
    const result = await runOnce({
      ...rest, mintingEnabled: false, releaseEnabled: false,
    });
    expect(result.completed).toBe(1);
    expect(issue).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    expect((await store.getHolderBalance('hkd', 'w1'))?.availableRaw).toBe(1000n);
  });

  it('settles a paid transfer without a distributor executor', async () => {
    await store.putHolderBalance({ assetId: 'hkd', account: 'w1', availableRaw: 0n, pendingRaw: 1000n });
    await store.saveOperation(op({ kind: 'transfer', externalRef: 'w2', payoutRef: EVM_PAYOUT }));
    const { transfers: _noDistributor, ...rest } = options();
    expect((await runOnce(rest)).completed).toBe(1);
    expect(transfer).not.toHaveBeenCalled();
    expect((await store.getHolderBalance('hkd', 'w1'))?.pendingRaw).toBe(0n);
  });

  it('settles a paid release for an asset that is no longer configured', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', payoutRef: EVM_PAYOUT,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));
    const result = await runOnce({
      ...options(),
      assets: DEFAULT_ASSETS.filter((a) => a.assetId !== 'gold'),
      releaseEnabled: false,
    });
    expect(result.completed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(2000n);
  });

  it('hands back, rather than signs, work its deployment cannot execute', async () => {
    // Simulates a store that hands out a row the executor's own claim filter
    // would have excluded (e.g. a stale deployment): it must never sign it.
    class LooseClaimStore extends MemoryStore {
      async claimPending(): Promise<Operation[]> {
        const row = await this.getOperation('op1');
        if (!row) return [];
        const claimed = { ...row, status: 'processing' as const, attempts: row.attempts + 1 };
        await this.saveOperation(claimed);
        return [claimed];
      }
    }
    const loose = new LooseClaimStore();
    await loose.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await loose.saveOperation(op());
    const result = await runOnce({ ...options(), store: loose, mintingEnabled: false });
    expect(result).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect(issue).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    // Left queued for a worker that can sign it.
    expect((await loose.getOperation('op1'))?.status).toBe('pending');
  });

  it('never credits a blank payout reference without a signer', async () => {
    // Signing is ENABLED here: the row is neither paid nor unpaid, so it must be
    // quarantined rather than settled as unpaid work. The empty string is the
    // trap — falsy, but still a reference.
    for (const payoutRef of ['', ' ', '\t', '\n']) {
      const isolated = new MemoryStore();
      await isolated.putReserve({ assetId: 'hkd', reserveRaw: 2n, supplyRaw: 0n, dustRaw: 0n });
      const issueLocal = vi.fn(async () => ({ txHash: 'x' }));
      const payLocal = vi.fn(async () => ({ txHash: 'y' }));
      await isolated.saveOperation(op({
        id: `blank-${JSON.stringify(payoutRef)}`,
        kind: 'mint', account: 'holder', amountRaw: '1', l1AmountRaw: '1',
        ref: undefined, destination: undefined, payoutRef,
      }));
      const result = await runOnce({
        ...options(), store: isolated, l1: { issue: issueLocal, pay: payLocal },
      });
      expect(result.failed).toBe(1);
      expect(issueLocal).not.toHaveBeenCalled();
      expect(payLocal).not.toHaveBeenCalled();
      const row = await isolated.getOperation(`blank-${JSON.stringify(payoutRef)}`);
      expect(row?.status).toBe('failed');
      expect(row?.payoutAttemptedAt).toBeTruthy();
      expect(row?.error).toMatch(/blank payout/);
      expect((await isolated.getHolderBalance('hkd', 'holder'))?.availableRaw ?? 0n).toBe(0n);
    }
  });

  it('leaves an unpaid deposit queued while the scanner is down', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());
    const result = await runOnce({ ...options(), deferDeposits: true });
    // Excluded at claim time, so it is neither claimed nor failed.
    expect(result).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect(issue).not.toHaveBeenCalled();
    // Still available for the next pass, not failed by the outage.
    expect((await store.getOperation('op1'))?.status).toBe('pending');
    expect((await store.getReserve('hkd'))?.supplyRaw).toBe(0n);
  });

  it('does not let deferred deposits starve a recorded payout', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    // Older unpaid deposits fill the batch; a newer paid row sits behind them.
    for (let i = 0; i < 4; i += 1) {
      await store.saveOperation(op({
        id: `d${i}`, ref: { chain: 'ethereum', txHash: `0xd${i}`, logIndex: 0 },
      }));
    }
    await store.saveOperation(op({
      id: 'paid', ref: { chain: 'ethereum', txHash: '0xpaid', logIndex: 0 }, payoutRef: '0xmint',
    }));
    // A two-row batch: without claim-time deferral it would pick the two oldest
    // deposits and never reach the paid row.
    const first = await runOnce({ ...options(), deferDeposits: true }, 2);
    expect(first.completed).toBe(1);
    expect((await store.getOperation('paid'))?.status).toBe('completed');
    expect((await store.getOperation('d0'))?.status).toBe('pending');
  });

  it('settles a recorded release even when its decimals no longer convert', async () => {
    // A paid release must not re-derive the external amount: after a decimals
    // change that conversion throws and would strand the ledger write.
    const assets = DEFAULT_ASSETS.map((a) =>
      a.assetId === 'gold' ? { ...a, externalDecimals: 2, l1Decimals: 6 } : a);
    await store.putReserve({ assetId: 'gold', reserveRaw: 3_000_000n, supplyRaw: 2_000_001n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2_000_001n });
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', payoutRef: EVM_PAYOUT,
      amountRaw: '1500001', l1AmountRaw: '1500001',
    }));
    const result = await runOnce({ ...options(), assets, releaseEnabled: false });
    expect(result.completed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(500_000n);
  });

  it('leaves mint work queued when signing is disabled', async () => {
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op());

    // A report-only deployment must not claim (and therefore fail) the work: it
    // stays pending so enabling signing settles it without a manual requeue.
    const result = await runOnce({ ...options(), mintingEnabled: false });
    expect(result).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect(issue).not.toHaveBeenCalled();
    const queued = await store.getOperation('op1');
    expect(queued?.status).toBe('pending');
    expect(queued?.attempts).toBe(0);
  });
});

describe('release execution', () => {
  it('releases the external asset and retires supply and reserve together', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({ kind: 'withdrawal', assetId: 'gold', amountRaw: '2000', l1AmountRaw: '2000' }));

    const result = await runOnce(options());
    expect(result.completed).toBe(1);
    // gold is 6dp on both sides, so the external amount equals the L1 amount
    expect(release).toHaveBeenCalledWith(
      'gold', 'w1', '0x2222222222222222222222222222222222222222', '2000',
      { operationId: 'op1' },
    );
    const reserve = await store.getReserve('gold');
    expect(reserve?.supplyRaw).toBe(2000n);
    expect(reserve?.reserveRaw).toBe(3000n);
    expect((await store.getHolderBalance('gold', 'w1'))?.pendingRaw).toBe(0n);
  });

  it('never settles a release with a malformed Ethereum payout hash', async () => {
    // `hasRecordedPayout` only requires one alphanumeric character, so these
    // strings would otherwise look like receipts. None identifies a transaction.
    const badHashes = ['0x', 'pending', `0x${'a'.repeat(63)}`, `0x${'g'.repeat(64)}`];
    for (const [index, txHash] of badHashes.entries()) {
      const isolated = new MemoryStore();
      await isolated.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
      await isolated.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
      const id = `bad-release-${index}`;
      await isolated.saveOperation(op({
        id,
        kind: 'withdrawal',
        assetId: 'gold',
        amountRaw: '2000',
        l1AmountRaw: '2000',
      }));
      const releaseLocal = vi.fn(async () => ({ txHash }));
      const result = await runOnce({
        ...options(),
        store: isolated,
        treasury: { release: releaseLocal },
      });
      expect(result).toEqual({ completed: 0, failed: 1, skipped: 0 });
      const failed = await isolated.getOperation(id);
      expect(failed?.status).toBe('failed');
      expect(failed?.payoutRef).toBeUndefined();
      expect(failed?.payoutAttemptedAt).toBeTruthy();
      expect(failed?.error).toMatch(/malformed Ethereum transaction hash/);
      // The ledger is untouched: no supply/reserve retirement, no pending release.
      expect((await isolated.getReserve('gold'))?.supplyRaw).toBe(4000n);
      expect((await isolated.getReserve('gold'))?.reserveRaw).toBe(5000n);
      expect((await isolated.getHolderBalance('gold', 'w1'))?.pendingRaw).toBe(2000n);
      await expect(requeue(isolated, id, () => '2026-01-04T00:00:00.000Z'))
        .rejects.toThrow(/payout outcome is ambiguous/);
      expect(releaseLocal).toHaveBeenCalledTimes(1);
    }
  });

  it('quarantines a stored malformed Ethereum payout without moving the ledger', async () => {
    // Restart with a legacy row written before receipt validation: the reference
    // is non-blank ASCII but cannot identify an Ethereum transaction.
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 5000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 1000n });
    await store.saveOperation(op({
      id: 'legacy-bad',
      kind: 'redeem',
      assetId: 'gold',
      amountRaw: '1000',
      l1AmountRaw: '1000',
      payoutRef: 'pending',
    }));
    const { verifyRedemption: _omit, ...rest } = options();
    const result = await runOnce({ ...rest, mintingEnabled: false, releaseEnabled: false });

    expect(result).toEqual({ completed: 0, failed: 1, skipped: 0 });
    const row = await store.getOperation('legacy-bad');
    expect(row?.status).toBe('failed');
    // The reference stays visible for reconciliation; it is not cleared into a
    // new signable operation.
    expect(row?.payoutRef).toBe('pending');
    expect(row?.payoutAttemptedAt).toBeTruthy();
    expect(row?.error).toMatch(/malformed Ethereum payout/);
    expect(issue).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(5000n);
    expect((await store.getReserve('gold'))?.reserveRaw).toBe(5000n);
    expect((await store.getHolderBalance('gold', 'w1'))?.pendingRaw).toBe(1000n);
    await expect(requeue(store, 'legacy-bad', () => '2026-01-04T00:00:00.000Z'))
      .rejects.toThrow(/payout outcome is ambiguous/);
  });

  it('leaves release work queued when no treasury is wired', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({ kind: 'withdrawal', assetId: 'gold', amountRaw: '2000', l1AmountRaw: '2000' }));

    const result = await runOnce({ ...options(), releaseEnabled: false });
    expect(result.failed).toBe(0);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.status).toBe('pending');
  });

  it('keeps a pending payout queued and settles only after it is finalized', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', payoutRef: EVM_PAYOUT,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));

    const pending = await runOnce({ ...options(), verifyPayout: async () => 'pending' });
    expect(pending).toEqual({ completed: 0, failed: 0, skipped: 1 });
    expect((await store.getOperation('op1'))?.status).toBe('pending');
    // The recorded hash is still there and the signer was not called again.
    expect((await store.getOperation('op1'))?.payoutRef).toBe(EVM_PAYOUT);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(4000n);

    const finalized = await runOnce(options());
    expect(finalized.completed).toBe(1);
    expect((await store.getOperation('op1'))?.status).toBe('completed');
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(2000n);
  });

  it('never settles a reverted or mismatched payout', async () => {
    for (const status of ['reverted', 'mismatch'] as const) {
      const isolated = new MemoryStore();
      await isolated.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
      await isolated.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
      const id = `release-${status}`;
      await isolated.saveOperation(op({
        id, kind: 'redeem', assetId: 'gold', payoutRef: EVM_PAYOUT,
        amountRaw: '2000', l1AmountRaw: '2000',
      }));
      const result = await runOnce({
        ...options(), store: isolated, verifyPayout: async () => status,
      });
      expect(result).toEqual({ completed: 0, failed: 1, skipped: 0 });
      const row = await isolated.getOperation(id);
      expect(row?.status).toBe('failed');
      expect(row?.payoutRef).toBe(EVM_PAYOUT);
      expect(row?.error).toMatch(status === 'reverted' ? /reverted/ : /does not match/);
      expect((await isolated.getReserve('gold'))?.supplyRaw).toBe(4000n);
      expect((await isolated.getReserve('gold'))?.reserveRaw).toBe(5000n);
      expect((await isolated.getHolderBalance('gold', 'w1'))?.pendingRaw).toBe(2000n);
    }
  });

  it('fails closed when external payout verification is not configured', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', payoutRef: EVM_PAYOUT,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));
    const { verifyPayout: _omit, ...withoutPayoutVerifier } = options();
    const result = await runOnce(withoutPayoutVerifier);
    expect(result.failed).toBe(1);
    const row = await store.getOperation('op1');
    expect(row?.status).toBe('failed');
    expect(row?.error).toContain('payout verification is not configured');
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(4000n);
  });

  it('settles a recorded release payout even without verification or a live treasury', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    // The treasury already paid; the original L1 funding output was swept since.
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', payoutRef: EVM_PAYOUT,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));
    const { verifyRedemption: _omit, ...withoutVerifier } = options();
    const result = await runOnce({ ...withoutVerifier, releaseEnabled: false });
    expect(result.completed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(2000n);
  });

  it('refuses a release without a verified destination', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({
      kind: 'withdrawal', assetId: 'gold', destination: undefined,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));

    const result = await runOnce(options());
    expect(result.failed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('verified destination');
  });

  it('refuses a release with no L1 funding transfer', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', ref: undefined,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));

    const result = await runOnce(options());
    expect(result.failed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('no L1 funding');
  });

  it('fails closed when redemption verification is not configured', async () => {
    const { verifyRedemption: _omit, ...withoutVerifier } = options();
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    await store.saveOperation(op({ kind: 'redeem', assetId: 'gold', amountRaw: '2000', l1AmountRaw: '2000' }));

    const result = await runOnce(withoutVerifier);
    expect(result.failed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('not configured');
  });

  it('does not pay twice when a failed operation already recorded its payout', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    // The payout succeeded but the ledger write did not; the operator requeued.
    await store.saveOperation(op({
      kind: 'redeem', assetId: 'gold', status: 'failed', payoutRef: EVM_PAYOUT,
      amountRaw: '2000', l1AmountRaw: '2000',
    }));
    await requeue(store, 'op1', () => '2026-01-03T00:00:00.000Z');

    const result = await runOnce(options());
    expect(result.completed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getReserve('gold'))?.supplyRaw).toBe(2000n);
    expect((await store.getOperation('op1'))?.status).toBe('completed');
  });

  it('refuses a requeue when a treasury release may already have run', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.putHolderBalance({ assetId: 'gold', account: 'w1', availableRaw: 0n, pendingRaw: 2000n });
    release.mockRejectedValueOnce(new Error('custody signer timeout'));
    await store.saveOperation(op({ kind: 'withdrawal', assetId: 'gold', amountRaw: '2000', l1AmountRaw: '2000' }));

    expect((await runOnce(options())).failed).toBe(1);
    expect((await store.getOperation('op1'))?.payoutAttemptedAt).toBeTruthy();
    // Releasing again would pay the destination twice; reconcile first.
    await expect(requeue(store, 'op1', () => '2026-01-04T00:00:00.000Z'))
      .rejects.toThrow(/payout outcome is ambiguous/);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('re-checks the L1 return at execution time', async () => {
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.saveOperation(op({ kind: 'redeem', assetId: 'gold', amountRaw: '2000', l1AmountRaw: '2000' }));
    const result = await runOnce({
      ...options(),
      verifyRedemption: async () => false,
    });
    expect(result.failed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('not confirmed');
  });

  it('refuses an L1 amount that is not representable at the external scale', async () => {    // eth is 18dp external; a 1-unit L1 amount is representable, so use a
    // synthetic asset whose external scale is coarser than L1.
    const assets = DEFAULT_ASSETS.map((a) =>
      a.assetId === 'hkd' ? { ...a, externalDecimals: 2, l1Decimals: 6 } : a);
    await store.putReserve({ assetId: 'hkd', reserveRaw: 2_000_000n, supplyRaw: 1_000_000n, dustRaw: 0n });
    await store.saveOperation(op({ kind: 'redeem', assetId: 'hkd', amountRaw: '1500001', l1AmountRaw: '1500001' }));

    const result = await runOnce({ ...options(), assets });
    expect(result.failed).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect((await store.getOperation('op1'))?.error).toContain('representable');
  });
});

describe('transfer execution', () => {
  it('calls the distributor and settles pending', async () => {
    await store.putHolderBalance({ assetId: 'hkd', account: 'w1', availableRaw: 0n, pendingRaw: 1000n });
    await store.saveOperation(op({ kind: 'transfer', externalRef: 'w2' }));
    expect((await runOnce(options())).completed).toBe(1);
    expect(transfer).toHaveBeenCalledWith('hkd', 'w1', 'w2', '1000');
    expect((await store.getHolderBalance('hkd', 'w1'))?.pendingRaw).toBe(0n);
  });

  it('settles a transfer with a recorded payout without paying it again', async () => {
    await store.putHolderBalance({ assetId: 'hkd', account: 'w1', availableRaw: 0n, pendingRaw: 1000n });
    // Recovered after a crash: the distributor already reported its hash.
    await store.saveOperation(op({ kind: 'transfer', externalRef: 'w2', payoutRef: EVM_PAYOUT }));
    expect((await runOnce(options())).completed).toBe(1);
    expect(transfer).not.toHaveBeenCalled();
    expect((await store.getHolderBalance('hkd', 'w1'))?.pendingRaw).toBe(0n);
  });

  it('leaves transfers queued when no distributor executor is wired', async () => {
    await store.putHolderBalance({ assetId: 'hkd', account: 'w1', availableRaw: 0n, pendingRaw: 1000n });
    await store.saveOperation(op({ kind: 'transfer', externalRef: 'w2' }));
    const { transfers: _omit, ...withoutTransfers } = options();
    expect(await runOnce(withoutTransfers)).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect((await store.getOperation('op1'))?.status).toBe('pending');
  });
});

describe('requeue', () => {
  it('only requeues failed operations and preserves attempts', async () => {
    const now = () => '2026-01-02T00:00:00.000Z';
    await store.saveOperation(op({ status: 'failed', attempts: 3, error: 'boom' }));
    const next = await requeue(store, 'op1', now);
    expect(next.status).toBe('pending');
    expect(next.error).toBeUndefined();
    expect(next.attempts).toBe(3);
    await expect(requeue(store, 'op1', now)).rejects.toThrow(/only failed/);
  });
});
