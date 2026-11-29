import { describe, expect, it } from 'vitest';
import type { Operation } from '../src/domain.js';
import { hasRecordedPayout, hasUsablePayout, isMalformedExternalPayout, MemoryStore, type RedeemIntentRecord } from '../src/store.js';

const op = (over: Partial<Operation> = {}): Operation => ({
  id: 'op1',
  kind: 'redeem',
  assetId: 'usdt',
  account: 'w1',
  amountRaw: '1000',
  l1AmountRaw: '1000',
  status: 'pending',
  ref: { chain: 'l1-order', txHash: '0xabc', logIndex: 0 },
  destination: '0x2222222222222222222222222222222222222222',
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const record = (over: Partial<RedeemIntentRecord> = {}): RedeemIntentRecord => ({
  assetId: 'usdt',
  account: 'w1',
  nonce: 'nonce-0001',
  intentHash: 'hash-1',
  destination: '0x2222222222222222222222222222222222222222',
  amountRaw: '1000',
  expiry: 1_800_000_000_000,
  operationId: 'op1',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('redeem request reservation', () => {
  it('reserves the nonce, hash, L1 funding ref and operation in one call', async () => {
    const store = new MemoryStore();
    expect(await store.putRedeemRequest(record(), op(), 1000n)).toEqual({ ok: true, debited: false });
    expect(await store.getOperation('op1')).toBeDefined();
    // Same nonce is a replay.
    expect(await store.putRedeemRequest(record(), op({ id: 'op2' }), 1000n))
      .toEqual({ ok: false, reason: 'replay' });
    // A different nonce over the same L1 funding output is a replay too.
    expect(await store.putRedeemRequest(
      record({ nonce: 'nonce-0002', intentHash: 'hash-2' }),
      op({ id: 'op3' }),
      1000n,
    )).toEqual({ ok: false, reason: 'replay' });
  });

  it('debits a balance only when it covers the amount', async () => {
    const store = new MemoryStore();
    await store.putHolderBalance({
      assetId: 'usdt', account: 'w1', availableRaw: 1500n, pendingRaw: 0n,
    });
    expect(await store.putRedeemRequest(record(), op(), 1000n)).toEqual({ ok: true, debited: true });
    let balance = await store.getHolderBalance('usdt', 'w1');
    expect(balance?.availableRaw).toBe(500n);
    expect(balance?.pendingRaw).toBe(1000n);

    // A holder who bought the token on-market has no issuer balance; the L1
    // funding is still the authorization, so the request succeeds un-debited.
    const second = new MemoryStore();
    expect(await second.putRedeemRequest(record(), op(), 1000n)).toEqual({ ok: true, debited: false });
    balance = await second.getHolderBalance('usdt', 'w1');
    expect(balance).toBeUndefined();
  });

  it('counts admitted-but-unminted wraps against the cumulative contract cap', async () => {
    const store = new MemoryStore();
    const wrap = (id: string, nonce: string, txHash: string) => op({
      id,
      kind: 'wrap',
      ref: { chain: 'l1-order', txHash, logIndex: 0 },
    });
    const admission = { onChainRaw: 0n, maxSupplyRaw: 1_500n };
    // The first 1,000 is admitted and credited in one transaction.
    expect(await store.putRedeemRequest(
      record({ nonce: 'n1', intentHash: 'h1', operationId: 'w1' }),
      wrap('w1', 'n1', '0x01'),
      0n,
      { reserveDeltaRaw: 1_000n, admission },
    )).toEqual({ ok: true, debited: false });
    expect(await store.sumAdmittedBridgeMints('usdt')).toBe(1_000n);

    // The second would make 2,000 > 1,500: refused at admission, before the
    // user's L1 BIG could be sent, and writes nothing.
    expect(await store.putRedeemRequest(
      record({ nonce: 'n2', intentHash: 'h2', operationId: 'w2' }),
      wrap('w2', 'n2', '0x02'),
      0n,
      { reserveDeltaRaw: 1_000n, admission },
    )).toEqual({ ok: false, reason: 'exceeds-cap' });
    expect(await store.getOperation('w2')).toBeUndefined();
    expect((await store.getReserve('usdt'))?.reserveRaw).toBe(1_000n);
    expect(await store.sumAdmittedBridgeMints('usdt')).toBe(1_000n);

    // Once the mint is recorded, it is in the contract's totalSupply and no
    // longer counts as admitted capacity.
    await store.saveOperation({ ...wrap('w1', 'n1', '0x01'), payoutRef: `0x${'ab'.repeat(32)}` });
    expect(await store.sumAdmittedBridgeMints('usdt')).toBe(0n);
  });

  it('keeps cap capacity reserved for a failed wrap that may be re-minted', async () => {
    const store = new MemoryStore();
    const wrap = (id: string, nonce: string, txHash: string) => op({
      id,
      kind: 'wrap',
      ref: { chain: 'l1-order', txHash, logIndex: 0 },
    });
    // A mint that landed but whose receipt verification failed: the row is
    // `failed` *with* a payout reference and will be retried.
    await store.saveOperation({
      ...wrap('w1', 'n1', '0x01'),
      status: 'failed',
      payoutRef: `0x${'ab'.repeat(32)}`,
    });
    // It is neither healthy in-flight supply nor admitted-but-unminted work...
    expect(await store.sumPendingBridgeMints('usdt')).toBe(0n);
    expect(await store.sumAdmittedBridgeMints('usdt')).toBe(0n);
    // ...but its capacity must stay reserved, or a newer wrap would take it and
    // then strand the user's L1 payment when the retry cannot mint.
    expect(await store.sumCapReservingBridgeMints('usdt')).toBe(1_000n);
    expect(await store.putRedeemRequest(
      record({ nonce: 'n2', intentHash: 'h2', operationId: 'w2' }),
      wrap('w2', 'n2', '0x02'),
      0n,
      { reserveDeltaRaw: 1_000n, admission: { onChainRaw: 0n, maxSupplyRaw: 1_500n } },
    )).toEqual({ ok: false, reason: 'exceeds-cap' });
    expect(await store.getOperation('w2')).toBeUndefined();

    // Once it is completed its amount is in `totalSupply`; a refunded row never
    // mints. Neither reserves capacity any more.
    await store.saveOperation({ ...wrap('w1', 'n1', '0x01'), status: 'completed' });
    expect(await store.sumCapReservingBridgeMints('usdt')).toBe(0n);
    await store.saveOperation({ ...wrap('w1', 'n1', '0x01'), status: 'refunded' });
    expect(await store.sumCapReservingBridgeMints('usdt')).toBe(0n);
  });

  it('sums unwraps that are still awaiting their L1 payout', async () => {
    const store = new MemoryStore();
    await store.saveOperation(op({ id: 'u1', kind: 'unwrap', l1AmountRaw: '700' }));
    await store.saveOperation(op({ id: 'u2', kind: 'unwrap', l1AmountRaw: '300' }));
    expect(await store.sumPendingBridgeUnwraps('usdt')).toBe(1_000n);

    await store.saveOperation(op({ id: 'u2', kind: 'unwrap', l1AmountRaw: '300', status: 'completed' }));
    expect(await store.sumPendingBridgeUnwraps('usdt')).toBe(700n);
    // Only a broadcast (recorded) payout has already spent the custody UTXO;
    // the cover check may subtract that amount, not an unpaid row.
    expect(await store.sumPaidBridgeUnwraps('usdt')).toBe(0n);
    await store.saveOperation(op({ id: 'u1', kind: 'unwrap', l1AmountRaw: '700', payoutRef: 'l1paytx' }));
    expect(await store.sumPaidBridgeUnwraps('usdt')).toBe(700n);
    expect(await store.sumPendingBridgeUnwraps('usdt')).toBe(700n);
  });

  it('refunds an unclaimed unwrap and never allows a later payout', async () => {
    const store = new MemoryStore();
    await store.saveOperation(op({ id: 'u1', kind: 'unwrap', l1AmountRaw: '700' }));
    expect(await store.sumBridgeUnwraps('usdt')).toBe(700n);

    const refunded = await store.refundOperation('u1', '2026-01-02T00:00:00.000Z');
    expect(refunded).toMatchObject({ status: 'refunded', l1AmountRaw: '700' });
    // A refunded row is not claimable, is not in-flight, is not paid and is no
    // longer ERC-20 custody: the external leg was returned off-chain.
    expect(await store.claimPending(10, { kinds: ['unwrap'] })).toEqual([]);
    expect(await store.sumPendingBridgeUnwraps('usdt')).toBe(0n);
    expect(await store.sumPaidBridgeUnwraps('usdt')).toBe(0n);
    expect(await store.sumBridgeUnwraps('usdt')).toBe(0n);
    expect(await store.refundOperation('u1', '2026-01-02T00:00:01.000Z')).toBeUndefined();

    // A signer reference or attempt means a chain leg may exist; refuse it.
    await store.saveOperation(op({ id: 'u2', kind: 'unwrap', payoutRef: 'l1paytx' }));
    expect(await store.refundOperation('u2', '2026-01-02T00:00:02.000Z')).toBeUndefined();
    await store.saveOperation(op({
      id: 'u3', kind: 'unwrap', payoutAttemptedAt: '2026-01-01T00:00:01.000Z',
    }));
    expect(await store.refundOperation('u3', '2026-01-02T00:00:03.000Z')).toBeUndefined();
  });
});

describe('transfer reservation', () => {
  it('debits and enqueues a transfer in one write', async () => {
    const store = new MemoryStore();
    const transfer = op({ kind: 'transfer', ref: undefined, destination: undefined, externalRef: 'w2' });
    // No balance yet: neither the debit nor the operation may be recorded.
    expect(await store.putTransfer(transfer, 1000n)).toBe('insufficient');
    expect(await store.getOperation('op1')).toBeUndefined();

    await store.putHolderBalance({ assetId: 'usdt', account: 'w1', availableRaw: 500n, pendingRaw: 0n });
    expect(await store.putTransfer(transfer, 1000n)).toBe('insufficient');
    expect(await store.getHolderBalance('usdt', 'w1')).toMatchObject({ availableRaw: 500n, pendingRaw: 0n });

    await store.putHolderBalance({ assetId: 'usdt', account: 'w1', availableRaw: 1500n, pendingRaw: 0n });
    expect(await store.putTransfer(transfer, 1000n)).toBe('reserved');
    expect(await store.getHolderBalance('usdt', 'w1')).toMatchObject({ availableRaw: 500n, pendingRaw: 1000n });
    // The same operation id cannot be enqueued (or debited) twice.
    expect(await store.putTransfer(transfer, 1000n)).toBe('replay');
    expect((await store.getHolderBalance('usdt', 'w1'))?.pendingRaw).toBe(1000n);
  });
});

describe('worker claims', () => {
  it('claims nothing for an empty kind list', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ id: 'dep', kind: 'deposit', ref: { chain: 'ethereum', txHash: '0xaa', logIndex: 0 } }));
    // `[]` must never be read as "all kinds".
    expect(await store.claimPending(10, { kinds: [] })).toEqual([]);
    expect((await store.getOperation('dep'))?.status).toBe('pending');
  });

  it('claims only the kinds this deployment can execute', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ id: 'dep', kind: 'deposit', ref: { chain: 'ethereum', txHash: '0xaa', logIndex: 0 } }));
    await store.saveOperation(op({ id: 'red', kind: 'redeem', ref: { chain: 'l1-order', txHash: 'ab'.repeat(32), logIndex: 1 } }));

    const claimed = await store.claimPending(10, { kinds: ['redeem'] });
    expect(claimed.map((row) => row.id)).toEqual(['red']);
    // The unclaimed deposit is untouched, not failed.
    expect((await store.getOperation('dep'))?.status).toBe('pending');
    expect((await store.getOperation('dep'))?.attempts).toBe(0);
  });

  it('recovers an abandoned claim, but flags one that may have broadcast', async () => {
    const store = new MemoryStore();
    const stale = '2026-01-01T00:00:00.000Z';
    const now = '2026-01-01T00:20:00.000Z';
    // Claimed and never touched: safe to retry.
    await store.saveOperation(op({ id: 'untouched', status: 'processing', updatedAt: stale }));
    // Claimed, then the signer started: the outcome is unknown.
    await store.saveOperation(op({
      id: 'ambiguous', status: 'processing', payoutAttemptedAt: stale, updatedAt: stale,
    }));

    expect(await store.recoverStaleClaims('2026-01-01T00:10:00.000Z', now))
      .toEqual({ released: 1, flagged: 1 });
    expect((await store.getOperation('untouched'))?.status).toBe('pending');
    const flagged = await store.getOperation('ambiguous');
    expect(flagged?.status).toBe('failed');
    expect(flagged?.error).toMatch(/reconcile/);
    // A claim inside the window is left to its live worker.
    await store.saveOperation(op({ id: 'fresh', status: 'processing', updatedAt: now }));
    expect(await store.recoverStaleClaims('2026-01-01T00:10:00.000Z', now))
      .toEqual({ released: 0, flagged: 0 });
    expect((await store.getOperation('fresh'))?.status).toBe('processing');
  });

  it('returns a recorded payout to pending so only settlement is retried', async () => {
    const store = new MemoryStore();
    const stale = '2026-01-01T00:00:00.000Z';
    // The signer reported a hash: the executor can settle without signing.
    await store.saveOperation(op({
      id: 'paid',
      kind: 'redeem',
      status: 'processing',
      payoutRef: `0x${'a1'.repeat(32)}`,
      payoutAttemptedAt: stale,
      updatedAt: stale,
    }));
    expect(await store.recoverStaleClaims('2026-01-01T00:10:00.000Z', '2026-01-01T00:20:00.000Z'))
      .toEqual({ released: 1, flagged: 0 });
    const row = await store.getOperation('paid');
    expect(row?.status).toBe('pending');
    expect(row?.payoutRef).toBe(`0x${'a1'.repeat(32)}`);
  });

  it('renews a claim only while the worker still owns it', async () => {    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ id: 'op1', kind: 'deposit', ref: { chain: 'ethereum', txHash: '0xab', logIndex: 0 } }));

    const [claimed] = await store.claimPending(1, { kinds: ['deposit'] });
    expect(await store.renewClaim('op1', claimed!.attempts)).toBe(true);

    // Another worker recovers and re-claims it: the old attempt number is stale.
    await store.recoverStaleClaims(
      new Date(Date.now() + 1_000).toISOString(),
      '2026-01-02T00:00:00.000Z',
    );
    expect(await store.renewClaim('op1', claimed!.attempts)).toBe(false);
    const [reclaimed] = await store.claimPending(1, { kinds: ['deposit'] });
    expect(reclaimed!.attempts).toBe(claimed!.attempts + 1);
    expect(await store.renewClaim('op1', claimed!.attempts)).toBe(false);
    expect(await store.renewClaim('op1', reclaimed!.attempts)).toBe(true);
  });

  it('refuses to reopen a row that a worker has since claimed', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({
      id: 'op1',
      kind: 'deposit',
      ref: { chain: 'ethereum', txHash: '0xab', logIndex: 0 },
      status: 'failed',
      attempts: 2,
      payoutAttemptedAt: '2026-01-01T00:00:00.000Z',
    }));

    // The operator's forced retry lands first; a worker then claims the row and
    // records its own attempt under the next generation.
    expect(await store.requeueOperation('op1', '2026-01-02T00:00:00.000Z', true)).toBeDefined();
    const [claimed] = await store.claimPending(1, { kinds: ['deposit'] });
    expect(claimed?.attempts).toBe(3);
    await store.saveClaim({ ...claimed!, status: 'processing' });

    // A second (stale) requeue must not reopen the row or reset its generation.
    expect(await store.requeueOperation('op1', '2026-01-02T00:01:00.000Z', true)).toBeUndefined();
    expect(await store.getOperation('op1')).toMatchObject({ status: 'processing', attempts: 3 });
    expect(await store.renewClaim('op1', 3)).toBe(true);
  });

  it('counts a reference only when it carries an ASCII alphanumeric character', () => {
    // The SQL twin is `payout_ref COLLATE "C" ~ '[A-Za-z0-9]'`; btrim() alone
    // strips spaces only, and `[[:alnum:]]` is locale-sensitive, which is how a
    // tab-only or non-ASCII reference used to slip through.
    for (const ref of ['', ' ', '\t', '\n', '\u00a0', '---', 'é']) {
      expect(hasRecordedPayout({ payoutRef: ref })).toBe(false);
    }
    expect(hasRecordedPayout({ payoutRef: '0xabc' })).toBe(true);
    expect(hasRecordedPayout({})).toBe(false);

    // External payouts need a real Ethereum transaction hash, not just any
    // alphanumeric string.
    const evmHash = `0x${'ab'.repeat(32)}`;
    expect(hasUsablePayout({ kind: 'redeem', payoutRef: evmHash })).toBe(true);
    expect(hasUsablePayout({ kind: 'redeem', payoutRef: 'pending' })).toBe(false);
    expect(hasUsablePayout({ kind: 'transfer', payoutRef: '0x' })).toBe(false);
    // Mint/deposit references live on L1 and keep the weaker rule.
    expect(hasUsablePayout({ kind: 'mint', payoutRef: '0xpaid' })).toBe(true);
    // A wrap mint is an Ethereum payout; an unwrap payout is an L1 hash.
    expect(hasUsablePayout({ kind: 'wrap', payoutRef: evmHash })).toBe(true);
    expect(hasUsablePayout({ kind: 'wrap', payoutRef: 'pending' })).toBe(false);
    expect(hasUsablePayout({ kind: 'unwrap', payoutRef: 'l1txhash' })).toBe(true);
    expect(isMalformedExternalPayout({ kind: 'wrap', payoutRef: 'pending' })).toBe(true);
    expect(isMalformedExternalPayout({ kind: 'unwrap', payoutRef: 'l1txhash' })).toBe(false);
    expect(isMalformedExternalPayout({ kind: 'redeem', payoutRef: 'pending' })).toBe(true);
    expect(isMalformedExternalPayout({ kind: 'mint', payoutRef: '0xpaid' })).toBe(false);
  });

  it('rejects an unusable signer receipt before journalling it', async () => {
    const store = new MemoryStore();
    await store.saveOperation(op({ id: 'op1', kind: 'mint', status: 'processing', attempts: 1 }));
    for (const ref of ['---', 'é', '', '   ', '\t']) {
      await expect(store.recordPayout('op1', 1, ref)).rejects.toThrow(/invalid payout receipt/);
    }
    // Neither a payout reference nor a receipt was recorded: the signer's
    // response is not evidence, and the row must be reconciled instead.
    expect((await store.getOperation('op1'))?.payoutRef).toBeUndefined();
    expect(await store.unresolvedFailures()).toBe(0);
  });

  it('does not treat a blank payout reference as a recorded payout', async () => {
    const store = new MemoryStore();
    await store.saveOperation(op({
      id: 'blank',
      kind: 'deposit',
      ref: { chain: 'ethereum', txHash: '0xab', logIndex: 0 },
      payoutRef: '   ',
    }));
    // Settlement-only claiming must not admit it: the hash is not evidence.
    expect(await store.claimPending(10, { kinds: [], includeRecordedPayouts: true })).toEqual([]);
    expect((await store.getOperation('blank'))?.status).toBe('pending');
  });

  it('requeues only failed rows and refuses an ambiguous one without force', async () => {
    const store = new MemoryStore();
    await store.saveOperation(op({
      id: 'op1',
      kind: 'redeem',
      status: 'failed',
      payoutAttemptedAt: '2026-01-01T00:00:00.000Z',
    }));
    // Ambiguous: the signer may already have paid.
    expect(await store.requeueOperation('op1', 't', false)).toBeUndefined();
    const forced = await store.requeueOperation('op1', 't', true);
    expect(forced).toMatchObject({ status: 'pending', attempts: 0 });
    // The evidence is preserved, so the next claim still sees it.
    expect(forced?.payoutAttemptedAt).toBe('2026-01-01T00:00:00.000Z');
    // Already pending: nothing left to requeue.
    expect(await store.requeueOperation('op1', 't', true)).toBeUndefined();
  });
});

describe('mint capacity reservations', () => {
  it('serializes headroom and is idempotent per operation', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    const caps = { maxSupplyRaw: 1000n, maxMintRaw: 1000n };

    expect(await store.reserveMint('a', 'usdt', 600n, caps)).toBe('reserved');
    // A requeue keeps its slot instead of double-counting it.
    expect(await store.reserveMint('a', 'usdt', 600n, caps)).toBe('reserved');
    expect(await store.reserveMint('b', 'usdt', 500n, caps)).toBe('exceeds');
    expect(await store.reserveMint('c', 'usdt', 400n, caps)).toBe('reserved');
    expect(await store.reserveMint('d', 'usdt', 1n, caps)).toBe('exceeds');

    // Releasing a reservation returns its headroom.
    await store.releaseMintReservation('a');
    expect(await store.reserveMint('d', 'usdt', 600n, caps)).toBe('reserved');
    expect(await store.reserveMint('e', 'usdt', 1n, caps)).toBe('exceeds');
  });

  it('consumes the reservation on settlement, not before', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    const caps = { maxSupplyRaw: 1000n, maxMintRaw: 1000n };
    await store.saveOperation(op({ id: 'a', kind: 'deposit' }));
    expect(await store.reserveMint('a', 'usdt', 600n, caps)).toBe('reserved');

    await store.settleOperation(
      op({ id: 'a', kind: 'deposit', status: 'completed' }),
      { kind: 'mint', amountRaw: 600n },
    );
    expect((await store.getReserve('usdt'))?.supplyRaw).toBe(600n);
    // Settled supply now backs the slot; 400 is the only headroom left.
    expect(await store.reserveMint('b', 'usdt', 400n, caps)).toBe('reserved');
    expect(await store.reserveMint('c', 'usdt', 1n, caps)).toBe('exceeds');
  });

  it('enforces the per-operation and total-supply caps', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 10_000n, supplyRaw: 0n, dustRaw: 0n });
    const caps = { maxSupplyRaw: 1500n, maxMintRaw: 1000n };
    expect(await store.reserveMint('a', 'usdt', 1001n, caps)).toBe('exceeds');
    expect(await store.reserveMint('a', 'usdt', 1000n, caps)).toBe('reserved');
    expect(await store.reserveMint('b', 'usdt', 501n, caps)).toBe('exceeds');
    expect(await store.reserveMint('b', 'usdt', 500n, caps)).toBe('reserved');
  });
});

describe('settlement', () => {
  it('applies the ledger effect once and ignores a replay', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ id: 'dep', kind: 'deposit' }));

    const completed = op({ id: 'dep', kind: 'deposit', status: 'completed' });
    expect(await store.settleOperation(completed, { kind: 'mint', amountRaw: 1000n })).toBe(true);
    expect((await store.getReserve('usdt'))?.supplyRaw).toBe(1000n);
    expect((await store.getHolderBalance('usdt', 'w1'))?.availableRaw).toBe(1000n);

    // A duplicate settlement must not add supply or balance again.
    expect(await store.settleOperation(completed, { kind: 'mint', amountRaw: 1000n })).toBe(false);
    expect((await store.getReserve('usdt'))?.supplyRaw).toBe(1000n);
    expect((await store.getHolderBalance('usdt', 'w1'))?.availableRaw).toBe(1000n);
  });

  it('refuses a mint beyond the reserve', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'usdt', reserveRaw: 500n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation(op({ id: 'dep', kind: 'deposit' }));
    await expect(store.settleOperation(
      op({ id: 'dep', kind: 'deposit', status: 'completed' }),
      { kind: 'mint', amountRaw: 1000n },
    )).rejects.toThrow(/reserve/);
    expect((await store.getReserve('usdt'))?.supplyRaw).toBe(0n);
  });
});
