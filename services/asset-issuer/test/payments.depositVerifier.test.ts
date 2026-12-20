import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ASSETS, findAssetConfig } from '../src/config.js';
import type { Operation } from '../src/domain.js';
import { runOnce } from '../src/executor.js';
import { MemoryStore } from '../src/store.js';
import {
  composeDepositVerifier,
  verifyFiatDeposit,
} from '../src/payments/depositVerifier.js';
import type { PaymentIntentRecord } from '../src/payments/types.js';

const USD = findAssetConfig(DEFAULT_ASSETS, 'usd')!;
const ACCOUNT = 'wallet-1';

const op = (over: Partial<Operation> = {}): Operation => ({
  id: 'bank-op',
  kind: 'deposit',
  assetId: 'usd',
  account: ACCOUNT,
  amountRaw: '100000000',
  l1AmountRaw: '100000000',
  status: 'pending',
  ref: { chain: 'bank:usd', txHash: 'FED-1', logIndex: 0 },
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const paymentIntent = (over: Partial<PaymentIntentRecord> = {}): PaymentIntentRecord => ({
  id: 'pay-1',
  account: ACCOUNT,
  assetId: 'usd',
  provider: 'stripe',
  method: 'card',
  amountRaw: '100000000',
  feeRaw: '2900000',
  netRaw: '97100000',
  currency: 'USD',
  status: 'created',
  instant: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

async function seedBank(store: MemoryStore, operation = op()): Promise<void> {
  const result = await store.creditBankDeposit(
    {
      id: 'bank-row',
      assetId: 'usd',
      bankTxId: 'FED-1',
      account: ACCOUNT,
      amountRaw: '100000000',
      currency: 'USD',
      status: 'credited',
      operationId: operation.id,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    operation,
    { assetId: 'usd', reserveDeltaRaw: 100_000_000n, dustDeltaRaw: 0n },
  );
  expect(result).toBe('credited');
}

async function seedPayment(
  store: MemoryStore,
  record: PaymentIntentRecord,
  operation: Operation,
): Promise<void> {
  await store.createPaymentIntent(record);
  const result = await store.creditPaymentDeposit(
    {
      ...record,
      providerIntentId: `cs_${record.id}`,
      providerChargeId: `pi_${record.id}`,
      updatedAt: '2026-01-01T00:00:01.000Z',
    },
    operation,
    { assetId: 'usd', reserveDeltaRaw: BigInt(record.netRaw), dustDeltaRaw: 0n },
  );
  expect(result).toBe('credited');
}

describe('fiat deposit verification', () => {
  it('accepts only the credited bank row that created the operation', async () => {
    const store = new MemoryStore();
    const operation = op();
    await seedBank(store, operation);

    expect(await verifyFiatDeposit(store, operation, USD)).toBe(true);
    expect(await verifyFiatDeposit(store, { ...operation, id: 'other' }, USD)).toBe(false);
    expect(await verifyFiatDeposit(store, { ...operation, account: 'someone-else' }, USD)).toBe(false);
    expect(await verifyFiatDeposit(store, { ...operation, amountRaw: '1' }, USD)).toBe(false);
    expect(await verifyFiatDeposit(store, { ...operation, l1AmountRaw: '1' }, USD)).toBe(false);
    expect(await verifyFiatDeposit(store, {
      ...operation,
      ref: { chain: 'bank:usd', txHash: 'FED-1', logIndex: 1 },
    }, USD)).toBe(false);
    expect(await verifyFiatDeposit(store, {
      ...operation,
      ref: { chain: 'bank:usd:extra', txHash: 'FED-1', logIndex: 0 },
    }, USD)).toBe(false);
    expect(await verifyFiatDeposit(store, operation, findAssetConfig(DEFAULT_ASSETS, 'gold')!))
      .toBe(false);
  });

  it('refuses an unmatched bank line and a missing reference', async () => {
    const store = new MemoryStore();
    const operation = op({ ref: { chain: 'bank:usd', txHash: 'UNMATCHED', logIndex: 0 } });
    await store.putBankDeposit({
      id: 'unmatched-row',
      assetId: 'usd',
      bankTxId: 'UNMATCHED',
      amountRaw: '100000000',
      currency: 'USD',
      status: 'unmatched',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(await verifyFiatDeposit(store, operation, USD)).toBe(false);

    const noRef = { ...op(), ref: undefined };
    expect(await verifyFiatDeposit(store, noRef, USD)).toBe(false);
  });

  it('verifies a succeeded card/PayPal intent by its own id and still requires succeeded', async () => {
    const store = new MemoryStore();
    const cardOp = op({
      id: 'card-op',
      amountRaw: '97100000',
      l1AmountRaw: '97100000',
      ref: { chain: 'stripe', txHash: 'cs_pay-card', logIndex: 0 },
      externalRef: 'pay-card',
    });
    await seedPayment(store, paymentIntent({ id: 'pay-card' }), cardOp);
    expect(await verifyFiatDeposit(store, cardOp, USD)).toBe(true);

    // A different provider intent id cannot claim the same payment row.
    expect(await verifyFiatDeposit(store, {
      ...cardOp,
      ref: { chain: 'stripe', txHash: 'cs_other', logIndex: 0 },
    }, USD)).toBe(false);
    // The stored provider must match the chain on the operation.
    expect(await verifyFiatDeposit(store, {
      ...cardOp,
      ref: { chain: 'paypal', txHash: 'cs_pay-card', logIndex: 0 },
    }, USD)).toBe(false);

    const paypalOp = op({
      id: 'paypal-op',
      amountRaw: '97100000',
      l1AmountRaw: '97100000',
      ref: { chain: 'paypal', txHash: 'cs_pay-paypal', logIndex: 0 },
      externalRef: 'pay-paypal',
    });
    await seedPayment(store, paymentIntent({ id: 'pay-paypal', provider: 'paypal', method: 'paypal' }), paypalOp);
    expect(await verifyFiatDeposit(store, paypalOp, USD)).toBe(true);

    const refusedOp = op({
      id: 'refund-op',
      amountRaw: '97100000',
      l1AmountRaw: '97100000',
      ref: { chain: 'stripe', txHash: 'cs_pay-refund', logIndex: 0 },
      externalRef: 'pay-refund',
    });
    await seedPayment(store, paymentIntent({ id: 'pay-refund' }), refusedOp);
    await store.savePaymentIntent({
      ...(await store.getPaymentIntent('pay-refund'))!,
      status: 'refunded',
      updatedAt: '2026-01-01T00:00:02.000Z',
    });
    expect(await verifyFiatDeposit(store, refusedOp, USD)).toBe(false);
  });

  it('falls back to the charge id only when no provider intent id was stored', async () => {
    const store = new MemoryStore();
    const operation = op({
      id: 'charge-op',
      amountRaw: '100000000',
      l1AmountRaw: '100000000',
      ref: { chain: 'stripe', txHash: 'pi_only', logIndex: 0 },
      externalRef: 'pay-charge',
    });
    const record = paymentIntent({ id: 'pay-charge', feeRaw: '0', netRaw: '100000000' });
    await store.createPaymentIntent(record);
    await store.creditPaymentDeposit(
      {
        ...record,
        providerChargeId: 'pi_only',
        updatedAt: '2026-01-01T00:00:01.000Z',
      },
      operation,
      { assetId: 'usd', reserveDeltaRaw: 100_000_000n, dustDeltaRaw: 0n },
    );
    expect(await verifyFiatDeposit(store, operation, USD)).toBe(true);
    expect(await verifyFiatDeposit(store, {
      ...operation,
      ref: { chain: 'stripe', txHash: 'pi_other', logIndex: 0 },
    }, USD)).toBe(false);
  });

  it('delegates EVM operations to the chain verifier and fails closed without one', async () => {
    const store = new MemoryStore();
    const evmOp = op({
      ref: { chain: 'ethereum', txHash: `0x${'ab'.repeat(32)}`, logIndex: 0 },
    });
    const onchain = vi.fn(async () => true);
    const verify = composeDepositVerifier(onchain, store);
    expect(await verify(evmOp, USD)).toBe(true);
    expect(onchain).toHaveBeenCalledWith(evmOp, USD);
    expect(await composeDepositVerifier(undefined, store)(evmOp, USD)).toBe(false);
  });

  it('lets a bank deposit mint with no Ethereum RPC client wired', async () => {
    const store = new MemoryStore();
    const operation = op();
    await seedBank(store, operation);
    const issue = vi.fn(async () => ({ txHash: 'issue' }));
    const pay = vi.fn(async () => ({ txHash: 'mint' }));
    const release = vi.fn(async () => ({ txHash: `0x${'a1'.repeat(32)}` }));

    const result = await runOnce({
      store,
      assets: DEFAULT_ASSETS,
      l1: { issue, pay },
      treasury: { release },
      now: () => '2026-01-01T00:00:02.000Z',
      verifyDeposit: composeDepositVerifier(undefined, store),
      verifyRedemption: async () => true,
      verifyPayout: async () => 'confirmed',
    });
    expect(result).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect(pay).toHaveBeenCalledWith('usd', ACCOUNT, '100000000', { operationId: 'bank-op' });
    expect((await store.getHolderBalance('usd', ACCOUNT))?.availableRaw).toBe(100_000_000n);
  });

  it('does not mint a payment refunded before the worker settles it', async () => {
    const store = new MemoryStore();
    const operation = op({
      id: 'card-op',
      amountRaw: '97100000',
      l1AmountRaw: '97100000',
      ref: { chain: 'stripe', txHash: 'cs_pay-card', logIndex: 0 },
      externalRef: 'pay-card',
    });
    await seedPayment(store, paymentIntent({ id: 'pay-card' }), operation);
    await store.savePaymentIntent({
      ...(await store.getPaymentIntent('pay-card'))!,
      status: 'refunded',
      updatedAt: '2026-01-01T00:00:02.000Z',
    });
    const issue = vi.fn(async () => ({ txHash: 'issue' }));
    const pay = vi.fn(async () => ({ txHash: 'mint' }));

    const result = await runOnce({
      store,
      assets: DEFAULT_ASSETS,
      l1: { issue, pay },
      treasury: { release: vi.fn() },
      now: () => '2026-01-01T00:00:03.000Z',
      verifyDeposit: composeDepositVerifier(undefined, store),
      verifyRedemption: async () => true,
      verifyPayout: async () => 'confirmed',
    });
    expect(result.failed).toBe(1);
    expect(issue).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    expect((await store.getOperation('card-op'))?.status).toBe('failed');
  });
});
