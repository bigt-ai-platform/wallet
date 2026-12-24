/**
 * PgStore smoke test against a real Postgres (run manually, not in CI).
 *
 *   docker run -d --name asset-issuer-db-test \
 *     -e POSTGRES_DB=asset_issuer -e POSTGRES_USER=asset_issuer \
 *     -e POSTGRES_PASSWORD=test1234 -p 55432:5432 postgres:16-alpine
 *   psql postgres://asset_issuer:test1234@127.0.0.1:55432/asset_issuer \
 *     -f services/asset-issuer/schema.sql
 *   npx tsx services/asset-issuer/test/pg-smoke.ts
 */
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { DEFAULT_ASSETS } from '../src/config.js';
import { PgStore } from '../src/store.pg.js';

const url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL
  ?? 'postgres://asset_issuer:test1234@127.0.0.1:55432/asset_issuer';

const store = new PgStore(url);
const now = () => new Date().toISOString();
let failures = 0;

function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

async function main() {
  await store.seedAssets(DEFAULT_ASSETS);

  const op = {
    id: `smoke_${Date.now()}`,
    kind: 'deposit' as const,
    assetId: 'usd',
    account: 'w1',
    amountRaw: '1500000',
    l1AmountRaw: '1500000',
    status: 'pending' as const,
    ref: { chain: 'ethereum', txHash: '0xABC', logIndex: 7 },
    idempotencyKey: 'smoke-key-1',
    attempts: 0,
    createdAt: now(),
    updatedAt: now(),
  };

  await store.saveOperation(op);
  check('insert + read by id', (await store.getOperation(op.id))?.account === 'w1');
  check('find by chain key (case-insensitive hash)',
    (await store.findOperationByKey('ethereum:0xabc:7'))?.id === op.id);
  check('find by client idempotency key',
    (await store.findOperationByClientKey('smoke-key-1'))?.id === op.id);

  await store.saveOperation({ ...op, status: 'processing', attempts: 1 });
  check('status advances', (await store.getOperation(op.id))?.status === 'processing');

  await store.saveOperation({ ...op, status: 'completed', attempts: 2 });
  check('completed is stored', (await store.getOperation(op.id))?.status === 'completed');

  let refused = false;
  try {
    await store.saveOperation({ ...op, status: 'failed', attempts: 3 });
  } catch (error) {
    refused = String(error).includes('completed');
  }
  check('completed is terminal (DB trigger refuses a rewrite)', refused);

  await store.putReserve({ assetId: 'usd', reserveRaw: 5_000_000n, supplyRaw: 1_500_000n, dustRaw: 0n });
  const reserve = await store.getReserve('usd');
  check('reserve round-trips as BigInt', reserve?.reserveRaw === 5_000_000n && reserve?.dustRaw === 0n);

  let overIssueRefused = false;
  try {
    await store.putReserve({ assetId: 'usd', reserveRaw: 1n, supplyRaw: 2n, dustRaw: 0n });
  } catch (error) {
    overIssueRefused = String(error).includes('reserve_covers_supply');
  }
  check('DB refuses supply > reserve', overIssueRefused);

  await store.putHolderBalance({ assetId: 'usd', account: 'w1', availableRaw: 10n, pendingRaw: 2n });
  check('holder balance round-trips',
    (await store.getHolderBalance('usd', 'w1'))?.pendingRaw === 2n);

  await store.putAttestation({
    assetId: 'usd', version: 1, reserveRaw: 5_000_000n, supplyRaw: 1_500_000n,
    documentHash: 'sha256:abc', publishedAt: now(),
  });
  check('attestation version 1', (await store.latestAttestation('usd'))?.version === 1);

  await store.putAttestation({
    assetId: 'usd', version: 2, reserveRaw: 6_000_000n, supplyRaw: 1_500_000n,
    documentHash: 'sha256:def', publishedAt: now(),
  });
  const latest = await store.latestAttestation('usd');
  check('latest attestation is the highest version', latest?.version === 2 && latest.documentHash === 'sha256:def');

  check('listOperationsByStatus ordering', (await store.listOperationsByStatus('completed', 10)).length >= 1);

  // Atomic deposit: the chain ref and the reserve credit commit together.
  const deposit = {
    ...op,
    id: 'smoke_dep',
    ref: { chain: 'ethereum', txHash: '0xDEF', logIndex: 1 },
    idempotencyKey: 'smoke-dep',
  };
  check('deposit credit applies once', await store.creditDeposit(
    { assetId: 'usd', reserveDeltaRaw: 100n, dustDeltaRaw: 0n }, deposit,
  ));
  check('deposit credit is idempotent on the chain ref', !(await store.creditDeposit(
    { assetId: 'usd', reserveDeltaRaw: 100n, dustDeltaRaw: 0n }, deposit,
  )));
  check('reserve was credited exactly once', (await store.getReserve('usd'))?.reserveRaw === 5_000_100n);

  // Atomic redemption reservation: nonce, L1 ref, operation and debit together.
  const redeem = {
    ...op,
    id: 'smoke_redeem',
    kind: 'redeem' as const,
    ref: { chain: 'l1-order', txHash: '0xFEED', logIndex: 0 },
    idempotencyKey: 'smoke-redeem',
    amountRaw: '5',
    l1AmountRaw: '5',
    destination: '0x2222222222222222222222222222222222222222',
  };
  const intent = {
    assetId: 'usd', account: 'w1', nonce: 'smoke-nonce', intentHash: 'smoke-hash',
    destination: redeem.destination, amountRaw: '5', expiry: Date.now() + 60_000,
    operationId: redeem.id, createdAt: now(),
  };
  check('redeem request reserves once', (await store.putRedeemRequest(intent, redeem, 5n)).ok);
  check('redeem replay is refused', !(await store.putRedeemRequest(
    { ...intent, nonce: 'smoke-nonce-2', intentHash: 'smoke-hash-2' },
    { ...redeem, id: 'smoke_redeem_2' },
    5n,
  )).ok);

  check('settle applies the release', await store.settleOperation(
    { ...redeem, status: 'completed', payoutRef: '0xpaid' },
    { kind: 'release', amountRaw: 5n },
  ));
  check('settle is a no-op on replay', !(await store.settleOperation(
    { ...redeem, status: 'completed', payoutRef: '0xpaid' },
    { kind: 'release', amountRaw: 5n },
  )));
  check('release retired supply and released pending',
    (await store.getReserve('usd'))?.supplyRaw === 1_499_995n
    && (await store.getHolderBalance('usd', 'w1'))?.pendingRaw === 2n);
  check('payout ref is stored', (await store.getOperation('smoke_redeem'))?.payoutRef === '0xpaid');

  // A wrap credits the reserve in the same transaction as the intent/operation.
  const wrap = {
    ...op,
    id: 'smoke_wrap',
    kind: 'wrap' as const,
    ref: { chain: 'l1-order', txHash: '0xBEEF', logIndex: 1 },
    idempotencyKey: 'smoke-wrap',
    amountRaw: '1000',
    l1AmountRaw: '1000',
    destination: '0x2222222222222222222222222222222222222222',
  };
  const wrapIntent = {
    ...intent,
    nonce: 'smoke-wrap-nonce',
    intentHash: 'smoke-wrap-hash',
    amountRaw: '1000',
    operationId: wrap.id,
  };
  const beforeWrap = (await store.getReserve('usd'))?.reserveRaw;
  const availableBeforeWrap = (await store.getHolderBalance('usd', 'w1'))?.availableRaw;
  check('wrap request reserves the intent and credits the reserve atomically',
    (await store.putRedeemRequest(wrapIntent, wrap, 0n, { reserveDeltaRaw: 1000n })).ok);
  check('wrap credits the reserve exactly once',
    (await store.getReserve('usd'))?.reserveRaw === (beforeWrap ?? 0n) + 1000n);
  check('wrap replay is refused', !(await store.putRedeemRequest(
    { ...wrapIntent, nonce: 'smoke-wrap-nonce-2', intentHash: 'smoke-wrap-hash-2' },
    { ...wrap, id: 'smoke_wrap_2' },
    0n,
    { reserveDeltaRaw: 1000n },
  )).ok);
  check('a refused wrap replay does not credit again',
    (await store.getReserve('usd'))?.reserveRaw === (beforeWrap ?? 0n) + 1000n);
  check('wrap settles as a bridge mint (supply follows the credited reserve)', await store.settleOperation(
    { ...wrap, status: 'completed', payoutRef: `0x${'a1'.repeat(32)}` },
    { kind: 'wrap', amountRaw: 1000n },
  ));
  check('wrap does not credit an L1 holder balance',
    (await store.getHolderBalance('usd', 'w1'))?.availableRaw === availableBeforeWrap);
  check('wrap listed as a deposit history row',
    (await store.listDeposits('w1', 'usd', 50)).some((row) => row.id === 'smoke_wrap'));

  // Admission must count admitted-but-unminted wraps, not only mints that
  // already have a payout reference, and must serialize the cumulative cap.
  const admittedBase = await store.sumAdmittedBridgeMints('usd');
  const capWrap = (id: string, nonce: string, amount: string) => ({
    intent: { ...wrapIntent, nonce, intentHash: `hash-${nonce}`, amountRaw: amount, operationId: id },
    op: {
      ...wrap,
      id,
      ref: { chain: 'l1-order', txHash: `0x${id.toUpperCase()}`, logIndex: 1 },
      idempotencyKey: id,
      amountRaw: amount,
      l1AmountRaw: amount,
    },
  });
  const first = capWrap('smoke_admit_1', 'smoke-admit-nonce-1', '1000');
  const second = capWrap('smoke_admit_2', 'smoke-admit-nonce-2', '1000');
  const admission = { onChainRaw: 0n, maxSupplyRaw: admittedBase + 1500n };
  check('admission counts an unminted wrap against the cumulative cap',
    (await store.putRedeemRequest(first.intent, first.op, 0n, { reserveDeltaRaw: 1000n, admission })).ok);
  check('admitted-but-unminted wraps are summed',
    (await store.sumAdmittedBridgeMints('usd')) === admittedBase + 1000n);
  const secondResult = await store.putRedeemRequest(
    second.intent, second.op, 0n, { reserveDeltaRaw: 1000n, admission },
  );
  check('the second wrap past the cumulative cap is refused',
    !secondResult.ok && secondResult.reason === 'exceeds-cap');
  check('a refused admission writes nothing',
    !(await store.getOperation('smoke_admit_2')));

  // A failed mint with a recorded payout is not healthy in-flight supply, but
  // its capacity cannot be handed to a newer wrap: the retry will mint again.
  // `/bridge/status` headroom and admission both use this cap-reserving sum.
  const admittedBeforeFailed = await store.sumAdmittedBridgeMints('usd');
  const pendingBeforeFailed = await store.sumPendingBridgeMints('usd');
  await store.saveOperation({
    ...op,
    id: 'smoke_failed_wrap',
    kind: 'wrap' as const,
    ref: { chain: 'l1-order', txHash: `0x${'b2'.repeat(32)}`, logIndex: 1 },
    idempotencyKey: 'smoke-failed-wrap',
    amountRaw: '1000',
    l1AmountRaw: '1000',
    status: 'failed' as const,
    payoutRef: `0x${'b2'.repeat(32)}`,
    error: 'receipt did not match',
  });
  check('a failed wrap is not in-flight supply',
    (await store.sumPendingBridgeMints('usd')) === pendingBeforeFailed);
  check('a failed wrap is not admitted-but-unminted work',
    (await store.sumAdmittedBridgeMints('usd')) === admittedBeforeFailed);
  check('a failed wrap still reserves cap capacity',
    (await store.sumCapReservingBridgeMints('usd')) === admittedBeforeFailed + 1000n);
  const afterFailed = capWrap('smoke_admit_3', 'smoke-admit-nonce-3', '1000');
  const failedCap = await store.putRedeemRequest(
    afterFailed.intent,
    afterFailed.op,
    0n,
    { reserveDeltaRaw: 1000n, admission: { onChainRaw: 0n, maxSupplyRaw: admittedBeforeFailed + 1500n } },
  );
  check('a failed wrap capacity is not handed to a newer wrap',
    !failedCap.ok && failedCap.reason === 'exceeds-cap');
  check('the wrap refused past a failed mint writes nothing',
    !(await store.getOperation('smoke_admit_3')));

  const unwrapRow = {
    ...op,
    id: 'smoke_unwrap',
    kind: 'unwrap' as const,
    ref: { chain: 'ethereum', txHash: `0x${'cd'.repeat(32)}`, logIndex: 0 },
    idempotencyKey: 'smoke-unwrap',
    amountRaw: '700',
    l1AmountRaw: '700',
  };
  await store.saveOperation(unwrapRow);
  check('an in-flight unwrap is summed for the invariant',
    (await store.sumPendingBridgeUnwraps('usd')) === 700n);
  check('an unpaid unwrap is not subtracted from custody cover',
    (await store.sumPaidBridgeUnwraps('usd')) === 0n);
  check('recorded unwraps are the ERC-20 custody total',
    (await store.sumBridgeUnwraps('usd')) === 700n);
  await store.saveOperation({ ...unwrapRow, payoutRef: 'l1-payout-smoke' });
  check('a broadcast payout is summed once for custody cover',
    (await store.sumPaidBridgeUnwraps('usd')) === 700n);
  check('a settled payout stays in recorded custody (no burn)',
    (await store.sumBridgeUnwraps('usd')) === 700n);

  const refundRow = {
    ...unwrapRow,
    id: 'smoke_refund',
    ref: { chain: 'ethereum', txHash: `0x${'ef'.repeat(32)}`, logIndex: 0 },
    idempotencyKey: 'smoke-refund',
    amountRaw: '300',
    l1AmountRaw: '300',
  };
  await store.saveOperation(refundRow);
  check('refund marks an unclaimed unwrap terminal',
    (await store.refundOperation('smoke_refund', new Date().toISOString()))?.status === 'refunded');
  check('a refunded unwrap is never claimed for a payout',
    (await store.claimPending(50, { kinds: ['unwrap'] })).every((row) => row.id !== 'smoke_refund'));
  check('a refunded unwrap is no longer in-flight',
    (await store.sumPendingBridgeUnwraps('usd')) === 700n);
  check('a refunded unwrap is no longer custody',
    (await store.sumBridgeUnwraps('usd')) === 700n);
  check('a refund cannot run twice',
    (await store.refundOperation('smoke_refund', new Date().toISOString())) === undefined);

  await store.putScanCursor('ethereum', 123);
  check('scan cursor round-trips', (await store.getScanCursor('ethereum')) === 123);
  await store.putScanProgress('ethereum', {
    windowFrom: 100, windowTo: 199, nextBatch: 4, planFingerprint: 'plan-abc', plan: 'plan-json',
  });
  check('scan progress round-trips',
    (await store.getScanProgress('ethereum'))?.windowFrom === 100
      && (await store.getScanProgress('ethereum'))?.windowTo === 199
      && (await store.getScanProgress('ethereum'))?.nextBatch === 4
      && (await store.getScanProgress('ethereum'))?.planFingerprint === 'plan-abc'
      && (await store.getScanProgress('ethereum'))?.plan === 'plan-json');
  await store.putScanProgress('ethereum', { windowFrom: 100, windowTo: 199, nextBatch: 5 });
  check('a per-batch checkpoint preserves the open window plan',
    (await store.getScanProgress('ethereum'))?.nextBatch === 5
      && (await store.getScanProgress('ethereum'))?.planFingerprint === 'plan-abc'
      && (await store.getScanProgress('ethereum'))?.plan === 'plan-json');
  await store.clearScanProgress('ethereum');
  check('scan progress clears', (await store.getScanProgress('ethereum')) === undefined);

  // Mint capacity reservations: serialize headroom, consume on settlement.
  // Use a clean asset so the numbers prove consumption, not a coincidence.
  await store.putReserve({ assetId: 'usd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
  const caps = { maxSupplyRaw: 1000n, maxMintRaw: 1000n };
  check('mint reservation applies', (await store.reserveMint('smoke_mint_a', 'usd', 100n, caps)) === 'reserved');
  check('mint reservation is idempotent', (await store.reserveMint('smoke_mint_a', 'usd', 100n, caps)) === 'reserved');
  check('mint reservation above the per-mint cap is refused',
    (await store.reserveMint('smoke_mint_b', 'usd', 1001n, caps)) === 'exceeds');
  await store.saveOperation({
    ...op,
    id: 'smoke_mint_a',
    assetId: 'usd',
    ref: { chain: 'ethereum', txHash: '0xMINT', logIndex: 0 },
    idempotencyKey: 'smoke-mint-a',
    amountRaw: '100',
    l1AmountRaw: '100',
  });
  check('settling a reserved mint consumes the reservation', await store.settleOperation(
    { ...op, id: 'smoke_mint_a', assetId: 'usd', status: 'completed', amountRaw: '100', l1AmountRaw: '100' },
    { kind: 'mint', amountRaw: 100n },
  ));
  // supply=100, no pending: 900 is exactly the remaining headroom. If the
  // settled reservation were still counted, this would exceed 1000.
  check('settlement freed the reservation (900 fits exactly)',
    (await store.reserveMint('smoke_mint_c', 'usd', 900n, caps)) === 'reserved');
  await store.releaseMintReservation('smoke_mint_c');

  // Claim ownership + stale recovery. `updated_at` on the claim is the lease;
  // `attempts` is the ownership token another worker cannot forge.
  await store.putReserve({ assetId: 'gold', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
  await store.saveOperation({
    ...op,
    id: 'smoke_claim',
    assetId: 'gold',
    ref: { chain: 'ethereum', txHash: '0xCLAIM', logIndex: 0 },
    idempotencyKey: 'smoke-claim',
    amountRaw: '10',
    l1AmountRaw: '10',
  });
  const claimed = (await store.claimPending(10, {
    kinds: ['deposit'],
    now: '2026-01-01T00:00:00.000Z',
  })).find((row) => row.id === 'smoke_claim');
  check('claim is filtered by kind and owns the row',
    claimed !== undefined && claimed.attempts >= 1);
  check('an empty kind list claims nothing',
    (await store.claimPending(10, { kinds: [] })).length === 0);
  check('the owner can renew its lease',
    await store.renewClaim('smoke_claim', claimed?.attempts ?? -1));
  check('another generation cannot renew it',
    !(await store.renewClaim('smoke_claim', (claimed?.attempts ?? 0) + 5)));

  // A recorded payout is not ambiguous: recovery must hand it back to pending so
  // only the settlement runs again.
  await store.saveOperation({
    ...op,
    id: 'smoke_paid',
    assetId: 'gold',
    ref: { chain: 'ethereum', txHash: '0xPAID', logIndex: 0 },
    idempotencyKey: 'smoke-paid',
    status: 'processing',
    attempts: 1,
    payoutRef: '0xpaid',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const recovered = await store.recoverStaleClaims(
    '2026-01-01T00:10:00.000Z',
    '2026-01-01T00:20:00.000Z',
  );
  check('stale claims are released', recovered.released >= 1);
  check('a recorded payout resumes at settlement',
    (await store.getOperation('smoke_paid'))?.status === 'pending');
  // The renewed lease is fresh, so recovery must leave it to its worker...
  check('a renewed lease is not reclaimed',
    (await store.getOperation('smoke_claim'))?.status === 'processing');
  // ...and a released row cannot be renewed by the generation that lost it.
  check('a released claim cannot be renewed by its old generation',
    !(await store.renewClaim('smoke_paid', 1)));

  const [next] = await store.claimPending(1, { kinds: ['deposit'] });
  if (!next) throw new Error('expected a recovered deposit');
  const stale = { ...next, attempts: next.attempts - 1 };
  check('stale signer cannot persist an attempt', !(await store.saveClaim({ ...stale, issuanceRef: 'attempted' })));
  check('stale signer cannot reserve mint capacity',
    await store.reserveMint(stale.id, stale.assetId, 1n, caps, stale.attempts) === 'claim-lost');
  check('stale signer cannot settle a recovered claim',
    !(await store.settleOperation(stale, { kind: 'mint', amountRaw: 1n }, stale.attempts)));
  const receipt = next.payoutRef ?? '0xknown';
  let invalidReceiptRefused = false;
  try {
    await store.recordPayout(next.id, next.attempts, '---');
  } catch (error) {
    invalidReceiptRefused = String(error).includes('invalid payout receipt');
  }
  check('an unusable signer receipt is rejected', invalidReceiptRefused);
  let nonAsciiReceiptRefused = false;
  try {
    await store.recordPayout(next.id, next.attempts, 'é');
  } catch (error) {
    nonAsciiReceiptRefused = String(error).includes('invalid payout receipt');
  }
  check('a non-ASCII signer receipt is rejected', nonAsciiReceiptRefused);
  check('a rejected receipt is not stored as a payout reference',
    (await store.getOperation(next.id))?.payoutRef === next.payoutRef);
  check('current generation can still write', await store.recordPayout(next.id, next.attempts, receipt));
  const before = await store.unresolvedFailures();
  check('a conflicting late receipt cannot take over the claim', !(await store.recordPayout(next.id, stale.attempts, '0xlate')));
  check('unmatched receipt is visible in durable health', await store.unresolvedFailures() === before + 1);
  check('the accepted payout is preserved', (await store.getOperation(next.id))?.payoutRef === receipt);

  // Conditional requeue: only a failed row moves, and a stale snapshot cannot
  // reopen one that a worker has since claimed.
  await store.saveOperation({
    ...op, id: 'smoke_requeue', assetId: 'gold', idempotencyKey: 'smoke-requeue',
    ref: { chain: 'ethereum', txHash: '0xREQUEUE', logIndex: 0 }, status: 'failed', attempts: 4,
  });
  check('requeue moves a failed row to pending',
    (await store.requeueOperation('smoke_requeue', now(), false))?.status === 'pending');
  check('requeue refuses a row that is no longer failed',
    (await store.requeueOperation('smoke_requeue', now(), false)) === undefined);
  const reclaim = (await store.claimPending(10, { kinds: ['deposit'] }))
    .find((row) => row.id === 'smoke_requeue');
  check('a claimed row cannot be requeued by a stale snapshot',
    reclaim !== undefined && (await store.requeueOperation('smoke_requeue', now(), true)) === undefined
      && (await store.getOperation('smoke_requeue'))?.attempts === reclaim.attempts);

  await store.saveOperation({
    ...op, id: 'smoke_ambiguous', assetId: 'gold', idempotencyKey: 'smoke-ambiguous',
    ref: { chain: 'ethereum', txHash: '0xAMB', logIndex: 0 }, status: 'failed',
    payoutAttemptedAt: now(),
  });
  check('an ambiguous row is refused without force',
    (await store.requeueOperation('smoke_ambiguous', now(), false)) === undefined);
  const forcedRequeue = await store.requeueOperation('smoke_ambiguous', now(), true);
  check('a forced requeue keeps the signer evidence',
    forcedRequeue?.status === 'pending' && !!forcedRequeue.payoutAttemptedAt);

  // A blank payout reference is not evidence: it must not be claimed as
  // settlement-only work (which is how a report-only worker could sign it).
  await store.saveOperation({
    ...op, id: 'smoke_blank_payout', assetId: 'gold', idempotencyKey: 'smoke-blank',
    ref: { chain: 'ethereum', txHash: '0xBLANK', logIndex: 0 }, status: 'pending', payoutRef: '   ',
  });
  const blankClaim = (await store.claimPending(50, { kinds: [], includeRecordedPayouts: true }))
    .find((row) => row.id === 'smoke_blank_payout');
  check('a blank payout reference is not settlement-only work', blankClaim === undefined);

  await store.saveOperation({
    ...op, id: 'smoke_blank_ambiguous', assetId: 'gold', idempotencyKey: 'smoke-blank-amb',
    ref: { chain: 'ethereum', txHash: '0xBLANKAMB', logIndex: 0 }, status: 'failed',
    payoutRef: '', payoutAttemptedAt: now(),
  });
  check('a blank payout reference stays ambiguous without force',
    (await store.requeueOperation('smoke_blank_ambiguous', now(), false)) === undefined);

  // A whitespace-only reference is not evidence on the SQL side either: the
  // decoder keeps it (so the executor can quarantine it) and the claim filter
  // must not treat it as settlement-only work.
  await store.saveOperation({
    ...op, id: 'smoke_tab_ref', assetId: 'gold', idempotencyKey: 'smoke-tab-ref',
    ref: { chain: 'ethereum', txHash: '0xTABREF', logIndex: 0 }, status: 'pending',
    payoutRef: '\t',
  });
  check('the decoder keeps a whitespace-only reference',
    (await store.getOperation('smoke_tab_ref'))?.payoutRef === '\t');
  check('a whitespace-only reference is not settlement-only work',
    (await store.claimPending(50, { kinds: [], includeRecordedPayouts: true }))
      .every((row) => row.id !== 'smoke_tab_ref'));
  await store.saveOperation({
    ...op, id: 'smoke_tab_ambiguous', assetId: 'gold', idempotencyKey: 'smoke-tab-amb',
    ref: { chain: 'ethereum', txHash: '0xTABAMB', logIndex: 0 }, status: 'failed',
    payoutRef: '\t', payoutAttemptedAt: now(),
  });
  check('a whitespace-only reference stays ambiguous for requeue',
    (await store.requeueOperation('smoke_tab_ambiguous', now(), false)) === undefined);

  // Non-ASCII letters are NOT evidence: `[[:alnum:]]` matches 'é' under
  // en_US.utf8 while JavaScript /[A-Za-z0-9]/ does not, so both the claim and
  // requeue predicates pin the locale-independent `C` collation.
  await store.saveOperation({
    ...op, id: 'smoke_nonascii_ref', assetId: 'gold', idempotencyKey: 'smoke-nonascii-ref',
    ref: { chain: 'ethereum', txHash: '0xNONASCII', logIndex: 0 }, status: 'pending',
    payoutRef: 'é',
  });
  check('a non-ASCII reference is not settlement-only work',
    (await store.claimPending(50, { kinds: [], includeRecordedPayouts: true }))
      .every((row) => row.id !== 'smoke_nonascii_ref'));
  await store.saveOperation({
    ...op, id: 'smoke_nonascii_ambiguous', assetId: 'gold', idempotencyKey: 'smoke-nonascii-amb',
    ref: { chain: 'ethereum', txHash: '0xNONASCIIAMB', logIndex: 0 }, status: 'failed',
    payoutRef: 'é', payoutAttemptedAt: now(),
  });
  check('a non-ASCII reference stays ambiguous for requeue',
    (await store.requeueOperation('smoke_nonascii_ambiguous', now(), false)) === undefined);

  // An external payout needs a real Ethereum hash: `'pending'` is alphanumeric
  // but not evidence. It must not reopen as signable work, and stale recovery
  // must flag it instead of releasing it to `pending`.
  await store.saveOperation({
    ...op, id: 'smoke_bad_evm_ref', kind: 'redeem', assetId: 'gold',
    idempotencyKey: 'smoke-bad-evm-ref',
    ref: { chain: 'l1-order', txHash: '0xBADREF', logIndex: 0 }, status: 'failed',
    destination: '0x2222222222222222222222222222222222222222',
    payoutRef: 'pending',
  });
  check('a malformed Ethereum payout reference is refused without force',
    (await store.requeueOperation('smoke_bad_evm_ref', now(), false)) === undefined);
  await store.saveOperation({
    ...op, id: 'smoke_bad_evm_stale', kind: 'redeem', assetId: 'gold',
    idempotencyKey: 'smoke-bad-evm-stale',
    ref: { chain: 'l1-order', txHash: '0xBADSTALE', logIndex: 0 }, status: 'processing',
    destination: '0x2222222222222222222222222222222222222222',
    payoutRef: 'pending', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  await store.recoverStaleClaims('2026-01-01T00:10:00.000Z', now());
  check('stale recovery flags a malformed Ethereum payout',
    (await store.getOperation('smoke_bad_evm_stale'))?.status === 'failed');

  // Claim-time deferral: an outage must not let unpaid deposits fill the batch
  // and hide recorded payouts behind them.
  await store.saveOperation({
    ...op, id: 'smoke_defer_dep', assetId: 'gold', idempotencyKey: 'smoke-defer-dep',
    ref: { chain: 'ethereum', txHash: '0xDEFERDEP', logIndex: 0 }, status: 'pending',
  });
  await store.saveOperation({
    ...op, id: 'smoke_defer_paid', assetId: 'gold', idempotencyKey: 'smoke-defer-paid',
    ref: { chain: 'ethereum', txHash: '0xDEFERPAID', logIndex: 0 }, status: 'pending',
    payoutRef: '0xpaid-defer',
  });
  const deferred = await store.claimPending(50, {
    kinds: [], includeRecordedPayouts: true, deferDeposits: true,
  });
  check('an outage excludes unpaid deposits but keeps recorded payouts',
    deferred.some((row) => row.id === 'smoke_defer_paid')
      && !deferred.some((row) => row.id === 'smoke_defer_dep'));
  const normal = await store.claimPending(50, { kinds: ['deposit'], includeRecordedPayouts: true });
  check('without an outage the deposit is claimable',
    normal.some((row) => row.id === 'smoke_defer_dep'));

  // The migration must apply the same rule to legacy rows. `[[:alnum:]]` marked
  // 'é' as alphanumeric under en_US.utf8, so a real re-apply of schema.sql has
  // to quarantine it (status failed, reference cleared) instead of leaving it
  // claimable as settlement-only work.
  await store.saveOperation({
    ...op, id: 'smoke_legacy_nonascii', assetId: 'gold', idempotencyKey: 'smoke-legacy-nonascii',
    ref: { chain: 'ethereum', txHash: '0xLEGACYNA', logIndex: 0 }, status: 'pending',
    payoutRef: 'é',
  });
  const schemaPool = new Pool({ connectionString: url });
  try {
    await schemaPool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  } finally {
    await schemaPool.end();
  }
  const migrated = await store.getOperation('smoke_legacy_nonascii');
  check('the migration quarantines a legacy non-ASCII reference',
    migrated?.status === 'failed' && migrated?.payoutRef === undefined
      && /unusable/.test(migrated?.error ?? ''));

  // USD on-ramp: server-issued bank reference + atomic bank/payment credit.
  const depositIntent = await store.createDepositIntent({
    reference: 'smoke-usd-ref',
    assetId: 'usd',
    account: 'w1',
    status: 'open',
    createdAt: now(),
  });
  check('creates and reads a bank reference',
    depositIntent.reference === 'smoke-usd-ref'
      && (await store.getDepositIntent('smoke-usd-ref'))?.status === 'open');

  // Other smoke cases already use `usd`; measure the delta instead of assuming
  // a zero starting reserve.
  const baseUsdReserve = (await store.getReserve('usd'))?.reserveRaw ?? 0n;
  const bankOp = {
    ...op,
    id: 'smoke_bank_op',
    assetId: 'usd',
    amountRaw: '25000000',
    l1AmountRaw: '25000000',
    idempotencyKey: 'smoke-bank-key',
    ref: { chain: 'bank:usd', txHash: 'smoke-bank-1', logIndex: 0 },
  };
  const bankCredit = await store.creditBankDeposit(
    {
      id: 'smoke_bank_row',
      assetId: 'usd',
      bankTxId: 'smoke-bank-1',
      reference: 'smoke-usd-ref',
      account: 'w1',
      amountRaw: '25000000',
      currency: 'USD',
      status: 'credited',
      createdAt: now(),
    },
    bankOp,
    { assetId: 'usd', reserveDeltaRaw: 25_000_000n, dustDeltaRaw: 0n },
  );
  check('bank credit is atomic and idempotent',
    bankCredit === 'credited'
      && (await store.getBankDeposit('usd', 'smoke-bank-1'))?.status === 'credited'
      && (await store.getDepositIntent('smoke-usd-ref'))?.status === 'used'
      && (await store.getReserve('usd'))?.reserveRaw === baseUsdReserve + 25_000_000n);
  check('a re-imported bank line is a duplicate',
    (await store.creditBankDeposit(
      {
        id: 'smoke_bank_row_2',
        assetId: 'usd',
        bankTxId: 'smoke-bank-1',
        account: 'w1',
        amountRaw: '25000000',
        currency: 'USD',
        status: 'credited',
        createdAt: now(),
      },
      { ...bankOp, id: 'smoke_bank_op_2' },
      { assetId: 'usd', reserveDeltaRaw: 25_000_000n, dustDeltaRaw: 0n },
    )) === 'duplicate'
      && (await store.getReserve('usd'))?.reserveRaw === baseUsdReserve + 25_000_000n);

  const payment = await store.createPaymentIntent({
    id: 'smoke_pay_1',
    account: 'w1',
    assetId: 'usd',
    provider: 'stripe',
    method: 'card',
    amountRaw: '100000000',
    feeRaw: '2900000',
    providerFeeRaw: '3940000',
    chargeRaw: '103940000',
    netRaw: '97100000',
    currency: 'USD',
    status: 'created',
    idempotencyKey: 'smoke-pay-key',
    instant: true,
    createdAt: now(),
    updatedAt: now(),
  });
  const replayPayment = await store.createPaymentIntent({
    ...payment.record,
    id: 'smoke_pay_2',
  });
  check('payment intent client key is idempotent',
    payment.created && !replayPayment.created && replayPayment.record.id === 'smoke_pay_1');
  const storedPayment = await store.getPaymentIntent('smoke_pay_1');
  check('payment intent provider fee and gross charge round-trip',
    storedPayment?.providerFeeRaw === '3940000' && storedPayment?.chargeRaw === '103940000');

  const bigSale = await store.createBigSale({
    id: 'smoke_big_1',
    account: 'w1',
    provider: 'stripe',
    method: 'wechat_pay',
    currency: 'CNY',
    amountRaw: '100000000',
    feeRaw: '7370000',
    chargeRaw: '107370000',
    bigAmountRaw: '10000000000',
    priceRawPerBig: '10000',
    status: 'created',
    createdAt: now(),
    updatedAt: now(),
  });
  const storedSale = await store.getBigSale('smoke_big_1');
  check('big sale provider fee and gross charge round-trip',
    bigSale.created && storedSale?.feeRaw === '7370000' && storedSale?.chargeRaw === '107370000');

  const paymentOp = {
    ...op,
    id: 'smoke_payment_op',
    assetId: 'usd',
    amountRaw: '97100000',
    l1AmountRaw: '97100000',
    idempotencyKey: 'smoke-payment-key',
    ref: { chain: 'stripe', txHash: 'cs_smoke', logIndex: 0 },
  };
  const paymentCredit = await store.creditPaymentDeposit(
    { ...payment.record, providerIntentId: 'cs_smoke', providerChargeId: 'pi_smoke', updatedAt: now() },
    paymentOp,
    { assetId: 'usd', reserveDeltaRaw: 97_100_000n, dustDeltaRaw: 0n },
  );
  check('payment credit marks the intent succeeded and creates the deposit',
    paymentCredit === 'credited'
      && (await store.getPaymentIntent('smoke_pay_1'))?.status === 'succeeded'
      && (await store.getOperation('smoke_payment_op'))?.kind === 'deposit'
      && (await store.getReserve('usd'))?.reserveRaw === baseUsdReserve + 122_100_000n);
  check('a replayed payment credit is a no-op',
    (await store.creditPaymentDeposit(
      { ...payment.record, providerIntentId: 'cs_smoke', updatedAt: now() },
      { ...paymentOp, id: 'smoke_payment_op_2' },
      { assetId: 'usd', reserveDeltaRaw: 97_100_000n, dustDeltaRaw: 0n },
    )) === 'duplicate'
      && (await store.getReserve('usd'))?.reserveRaw === baseUsdReserve + 122_100_000n);

  const paymentEvent = {
    provider: 'stripe' as const,
    providerEventId: 'evt_smoke_pay',
    eventType: 'checkout.session.completed',
    payload: { id: 'evt_smoke_pay' },
    signatureOk: true,
    receivedAt: now(),
  };
  check('payment event replay is idempotent',
    (await store.recordPaymentEvent(paymentEvent))
      && !(await store.recordPaymentEvent(paymentEvent))
      && (await store.getPaymentEvent('stripe', 'evt_smoke_pay'))?.eventType
        === 'checkout.session.completed');
  await store.markPaymentEventProcessed('stripe', 'evt_smoke_pay');
  check('payment event processed timestamp is stored',
    !!(await store.getPaymentEvent('stripe', 'evt_smoke_pay'))?.processedAt);

  await store.close();
  console.log(failures === 0 ? '\nRESULT=OK' : `\nRESULT=FAIL(${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error('smoke failed:', error);
  await store.close().catch(() => {});
  process.exit(1);
});
