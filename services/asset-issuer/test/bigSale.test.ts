import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ECKey, TestParams } from 'bigt-ai-ts';
import { DEFAULT_ASSETS } from '../src/config.js';
import { MemoryStore } from '../src/store.js';
import { buildServer } from '../src/server.js';
import { PaymentService } from '../src/payments/service.js';
import {
  BigSaleService,
  bigSaleConfigFromEnv,
  quoteBigSale,
  withBigSaleAsset,
  type BigSaleConfig,
} from '../src/payments/bigSale.js';
import type {
  CaptureVerdict,
  CreatePaymentIntent,
  CreatedPaymentIntent,
  ExpectedCapture,
  PaymentGateway,
  PaymentMethod,
  PaymentProviderId,
  ProviderEvent,
  ProviderIntentState,
} from '../src/payments/types.js';
import { runOnce } from '../src/executor.js';

const CONFIG: BigSaleConfig = {
  enabled: true,
  assetId: 'big-sale',
  priceRawPerBig: 10_000n,
  minAmountRaw: 1_000_000n,
  maxAmountRaw: 10_000_000_000n,
  feeBps: 0,
  feeFixedRaw: 0n,
  returnUrl: 'https://wallet.test/buy-big?status=return',
  cancelUrl: 'https://wallet.test/buy-big?status=cancel',
};

const ACCOUNT = ECKey.fromPrivate(new Uint8Array(32).fill(3)).toAddressString(new TestParams());
const PQ_ACCOUNT = '010102b1e43e2dee9359dd4b4cc5f08505cb5e78d2edc2eefb66674c970425433fa69d';

class FakeStripe implements PaymentGateway {
  readonly id: PaymentProviderId = 'stripe';
  readonly methods: readonly PaymentMethod[] = ['wechat_pay'];
  calls: CreatePaymentIntent[] = [];
  state: ProviderIntentState = {
    providerIntentId: 'cs_big_1',
    status: 'requires_action',
    amountRaw: 0n,
    currency: 'CNY',
    metadata: {},
  };

  async createIntent(request: CreatePaymentIntent): Promise<CreatedPaymentIntent> {
    this.calls.push(request);
    this.state = {
      providerIntentId: 'cs_big_1',
      status: 'requires_action',
      amountRaw: request.chargeRaw ?? request.amountRaw,
      currency: request.currency,
      metadata: { intentId: request.intentId, account: request.account },
    };
    return {
      providerIntentId: 'cs_big_1',
      status: 'requires_action',
      checkoutUrl: 'https://checkout.test/cs_big_1',
    };
  }

  async getIntent(): Promise<ProviderIntentState> {
    return this.state;
  }

  async verifyWebhook(rawBody: Uint8Array): Promise<ProviderEvent | null> {
    const payload = JSON.parse(Buffer.from(rawBody).toString('utf8')) as {
      id: string;
      intentId: string;
      type?: string;
    };
    return {
      provider: 'stripe',
      eventId: payload.id,
      type: payload.type ?? 'checkout.session.completed',
      intentId: payload.intentId,
      providerIntentId: 'cs_big_1',
      payload,
      signatureOk: true,
    };
  }

  async refund(): Promise<{ refundId: string }> {
    return { refundId: 're_big_1' };
  }

  async verifyCapture(
    _providerIntentId: string,
    expected: ExpectedCapture,
  ): Promise<CaptureVerdict> {
    if (this.state.status !== 'succeeded') {
      return { ok: false, retryable: true, reason: `payment is ${this.state.status}` };
    }
    if (this.state.currency !== expected.currency) return { ok: false, reason: 'wrong currency' };
    if (this.state.amountRaw !== expected.amountRaw) return { ok: false, reason: 'wrong amount' };
    if (expected.intentId && this.state.metadata.intentId
      && this.state.metadata.intentId !== expected.intentId) {
      return { ok: false, reason: 'payment belongs to another intent' };
    }
    if (expected.account && this.state.metadata.account
      && this.state.metadata.account !== expected.account) {
      return { ok: false, reason: 'payment belongs to another account' };
    }
    return { ok: true, chargeId: 'pi_big_1' };
  }
}

let app: FastifyInstance;
let store: MemoryStore;
let gateway: FakeStripe;
let bigSales: BigSaleService;

beforeEach(async () => {
  store = new MemoryStore();
  gateway = new FakeStripe();
  bigSales = new BigSaleService({
    store,
    config: CONFIG,
    gateway,
    ready: true,
    now: () => '2026-01-01T00:00:00.000Z',
    newId: () => 'big-order-1',
    newOperationId: () => 'big-op-1',
  });
  const payments = new PaymentService({
    store,
    assets: DEFAULT_ASSETS,
    gateways: [gateway],
    methods: [],
    instantMaxRaw: 0n,
    returnUrl: 'https://wallet.test/usd-deposit?status=return',
    cancelUrl: 'https://wallet.test/usd-deposit?status=cancel',
    bigSales,
  });
  app = buildServer({
    store,
    assets: DEFAULT_ASSETS,
    payments,
    bigSales,
    bankToken: 'bank-secret',
  });
});

async function closeApp() {
  await app.close();
}

describe('BIG sale configuration and quoting', () => {
  it('parses defaults and fails closed on typos or an asset collision', () => {
    const defaults = bigSaleConfigFromEnv({});
    expect(defaults).toMatchObject({
      enabled: false,
      assetId: 'big-sale',
      priceRawPerBig: 10_000n,
      minAmountRaw: 1_000_000n,
      maxAmountRaw: 10_000_000_000n,
      feeBps: 500,
      feeFixedRaw: 2_000_000n,
    });
    expect(bigSaleConfigFromEnv({ BIG_SALE_FEE_BPS: '0', BIG_SALE_FEE_FIXED_CNY: '0' }))
      .toMatchObject({ feeBps: 0, feeFixedRaw: 0n });
    expect(() => bigSaleConfigFromEnv({ BIG_SALE_FEE_BPS: '10000' }))
      .toThrow(/BIG_SALE_FEE_BPS/);
    expect(() => bigSaleConfigFromEnv({ BIG_SALE_FEE_FIXED_CNY: '1.001' }))
      .toThrow(/BIG_SALE_FEE_FIXED_CNY|decimal/);
    expect(() => bigSaleConfigFromEnv({ BIG_SALE_ENABLED: 'yes' })).toThrow(/BIG_SALE_ENABLED/);
    expect(() => bigSaleConfigFromEnv({ BIG_SALE_PRICE_CNY: '0' })).toThrow(/BIG_SALE_PRICE_CNY/);
    expect(() => bigSaleConfigFromEnv({ BIG_SALE_MIN_CNY: '10', BIG_SALE_MAX_CNY: '9' }))
      .toThrow(/BIG_SALE_MIN_CNY/);
    expect(() => bigSaleConfigFromEnv({ BIG_SALE_MIN_CNY: '1.001' }))
      .toThrow(/2 decimal places/);
    expect(() => withBigSaleAsset(DEFAULT_ASSETS, { ...CONFIG, assetId: 'usd' }))
      .toThrow(/collides/);
  });

  it('quotes CNY in fen and delivers whole BIG at 0.01 CNY per BIG', () => {
    expect(quoteBigSale('100', CONFIG)).toEqual({
      amountRaw: 100_000_000n,
      bigAmountRaw: 10_000_000_000n, // 10,000 BIG at 6 decimals
      priceRawPerBig: 10_000n,
    });
    expect(quoteBigSale('1.50', CONFIG).bigAmountRaw).toBe(150_000_000n); // 150 BIG
    expect(() => quoteBigSale('100.001', CONFIG)).toThrow(/2 decimal places/);
    expect(() => quoteBigSale('0.5', CONFIG)).toThrow(/between/);
    expect(() => quoteBigSale('10001', CONFIG)).toThrow(/between/);

    const withSale = withBigSaleAsset(DEFAULT_ASSETS, CONFIG);
    expect(withSale.map((asset) => asset.assetId)).toEqual(['usd', 'gold', 'eth', 'big-sale']);
    expect(withSale.find((asset) => asset.assetId === 'big-sale')).toMatchObject({
      symbol: 'BIG', l1TokenId: 'bc', externalDecimals: 6, l1Decimals: 6, enabled: true,
    });
  });

  it('reports an unready service without exposing secrets', async () => {
    const disabled = new BigSaleService({
      store,
      config: { ...CONFIG, enabled: false },
      gateway,
      ready: false,
    });
    expect(disabled.configView()).toMatchObject({
      enabled: false,
      ready: false,
      reason: 'disabled',
      symbol: 'BIG',
      currency: 'CNY',
      method: 'wechat_pay',
    });
    await expect(disabled.createOrder({ account: ACCOUNT, amount: '100' }))
      .rejects.toThrow(/disabled/);
  });
});

describe('direct BIG purchase routes', () => {
  it('publishes ready config with the CNY price and limits', async () => {
    const res = await app.inject({ method: 'GET', url: '/big-buy/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      enabled: true,
      ready: true,
      symbol: 'BIG',
      l1TokenId: 'bc',
      decimals: 6,
      provider: 'stripe',
      method: 'wechat_pay',
      currency: 'CNY',
      priceRawPerBig: '10000',
      priceCnyPerBig: '0.01',
      minAmountRaw: '1000000',
      maxAmountRaw: '10000000000',
    });
  });

  it('starts a WeChat Pay Checkout session in CNY and returns the BIG quote', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: ACCOUNT, amount: '100', idempotencyKey: 'buy-1' },
    });
    expect(res.statusCode).toBe(200);
    const order = res.json() as {
      orderId: string;
      status: string;
      amountRaw: string;
      bigAmountRaw: string;
      checkoutUrl: string;
      method: string;
      currency: string;
    };
    expect(order).toMatchObject({
      orderId: 'big-order-1',
      status: 'requires_action',
      method: 'wechat_pay',
      currency: 'CNY',
      amountRaw: '100000000',
      bigAmountRaw: '10000000000',
      checkoutUrl: 'https://checkout.test/cs_big_1',
    });
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]).toMatchObject({
      intentId: 'big-order-1',
      account: ACCOUNT,
      assetId: 'big-sale',
      amountRaw: 100_000_000n,
      currency: 'CNY',
      method: 'wechat_pay',
      returnUrl: 'https://wallet.test/buy-big?status=return',
      cancelUrl: 'https://wallet.test/buy-big?status=cancel',
    });
    expect(gateway.calls[0]!.productName).toContain('10000 BIG');

    const replay = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: ACCOUNT, amount: '100', idempotencyKey: 'buy-1' },
    });
    expect((replay.json() as { orderId: string }).orderId).toBe('big-order-1');
    expect(gateway.calls).toHaveLength(1);
  });

  it('adds the Stripe fee on top of the CNY price and verifies the gross capture', async () => {
    const feeConfig: BigSaleConfig = { ...CONFIG, feeBps: 500, feeFixedRaw: 2_000_000n };
    const feeGateway = new FakeStripe();
    const feeStore = new MemoryStore();
    let orderSeq = 0;
    let opSeq = 0;
    const feeSales = new BigSaleService({
      store: feeStore,
      config: feeConfig,
      gateway: feeGateway,
      ready: true,
      now: () => '2026-01-01T00:00:00.000Z',
      newId: () => `big-fee-order-${++orderSeq}`,
      newOperationId: () => `big-fee-op-${++opSeq}`,
    });
    const feePayments = new PaymentService({
      store: feeStore,
      assets: DEFAULT_ASSETS,
      gateways: [feeGateway],
      methods: [],
      instantMaxRaw: 0n,
      returnUrl: 'https://wallet.test/usd-deposit?status=return',
      cancelUrl: 'https://wallet.test/usd-deposit?status=cancel',
      bigSales: feeSales,
    });
    const feeApp = buildServer({
      store: feeStore,
      assets: DEFAULT_ASSETS,
      payments: feePayments,
      bigSales: feeSales,
      bankToken: 'bank-secret',
    });
    try {
      const config = await feeApp.inject({ method: 'GET', url: '/big-buy/config' });
      expect(config.json()).toMatchObject({ feeBps: 500, feeFixedRaw: '2000000' });

      const created = await feeApp.inject({
        method: 'POST',
        url: '/big-buy/orders',
        payload: { account: ACCOUNT, amount: '100' },
      });
      expect(created.statusCode).toBe(200);
      const order = created.json() as {
        orderId: string;
        amountRaw: string;
        amount: string;
        feeRaw: string;
        fee: string;
        chargeRaw: string;
        charge: string;
        bigAmountRaw: string;
      };
      expect(order).toMatchObject({
        amountRaw: '100000000',
        amount: '100',
        feeRaw: '7370000', // (100 + 2) / 0.95 = 107.37 CNY, rounded up
        fee: '7.37',
        chargeRaw: '107370000',
        charge: '107.37',
        bigAmountRaw: '10000000000', // 10,000 BIG, unchanged by the fee
      });
      expect(feeGateway.calls[0]).toMatchObject({
        amountRaw: 100_000_000n,
        chargeRaw: 107_370_000n,
        feeRaw: 7_370_000n,
        netRaw: 100_000_000n,
      });
      expect(feeGateway.state.amountRaw).toBe(107_370_000n);

      // Paying only the CNY price without the fee is not accepted.
      feeGateway.state = {
        providerIntentId: 'cs_big_1',
        status: 'succeeded',
        amountRaw: 100_000_000n,
        currency: 'CNY',
        metadata: { intentId: order.orderId, account: ACCOUNT },
        chargeId: 'pi_big_under',
      };
      const under = await feeApp.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: { id: 'evt_fee_under', intentId: order.orderId },
      });
      expect(under.statusCode).toBe(200);
      expect(under.json()).toMatchObject({ ignored: true });
      expect(await feeStore.getOperation('big-fee-op-1')).toBeUndefined();

      // A fresh order paid with the fee is credited for the same BIG amount.
      const second = await feeApp.inject({
        method: 'POST',
        url: '/big-buy/orders',
        payload: { account: ACCOUNT, amount: '100' },
      });
      expect(second.statusCode).toBe(200);
      const secondOrder = second.json() as { orderId: string; chargeRaw: string };
      expect(secondOrder.chargeRaw).toBe('107370000');
      feeGateway.state = {
        ...feeGateway.state,
        status: 'succeeded',
        amountRaw: 107_370_000n,
        metadata: { intentId: secondOrder.orderId, account: ACCOUNT },
        chargeId: 'pi_big_fee',
      };
      const ok = await feeApp.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: { id: 'evt_fee_ok', intentId: secondOrder.orderId },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ credited: true, operationId: 'big-fee-op-1' });
      expect(await feeStore.getOperation('big-fee-op-1')).toMatchObject({
        amountRaw: '100000000',
        l1AmountRaw: '10000000000',
      });
    } finally {
      await feeApp.close();
    }
  });

  it('refuses a PQ account, a bad amount and a missing account', async () => {
    const pq = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: PQ_ACCOUNT, amount: '100' },
    });
    expect(pq.statusCode).toBe(400);
    expect((pq.json() as { error: string }).error).toMatch(/base58 \(EC\)/);

    const small = await app.inject({
      method: 'POST', url: '/big-buy/orders', payload: { account: ACCOUNT, amount: '0.5' },
    });
    expect(small.statusCode).toBe(400);
    expect((small.json() as { error: string }).error).toMatch(/between/);

    const missing = await app.inject({
      method: 'POST', url: '/big-buy/orders', payload: { account: ACCOUNT },
    });
    expect(missing.statusCode).toBe(400);
    expect(gateway.calls).toHaveLength(0);
  });

  it('credits a verified Stripe capture into a pending big_buy payout without touching reserves', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: ACCOUNT, amount: '100' },
    });
    const { orderId } = created.json() as { orderId: string };
    gateway.state = {
      providerIntentId: 'cs_big_1',
      status: 'succeeded',
      amountRaw: 100_000_000n,
      currency: 'CNY',
      metadata: { intentId: orderId, account: ACCOUNT },
      chargeId: 'pi_big_1',
    };

    const event = { id: 'evt_big_1', intentId: orderId, type: 'checkout.session.completed' };
    const first = await app.inject({ method: 'POST', url: '/webhooks/stripe', payload: event });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ credited: true, operationId: 'big-op-1' });

    const op = await store.getOperation('big-op-1');
    expect(op).toMatchObject({
      kind: 'big_buy',
      assetId: 'big-sale',
      account: ACCOUNT,
      amountRaw: '100000000',
      l1AmountRaw: '10000000000',
      status: 'pending',
      externalRef: orderId,
    });
    expect(await store.getReserve('big-sale')).toBeUndefined();
    expect(await store.listReserves()).toEqual([]);

    const viewed = await app.inject({
      method: 'GET',
      url: `/big-buy/orders/${orderId}?account=${encodeURIComponent(ACCOUNT)}`,
    });
    expect(viewed.statusCode).toBe(200);
    expect(viewed.json()).toMatchObject({
      orderId,
      status: 'paid',
      operationId: 'big-op-1',
      bigAmountRaw: '10000000000',
    });

    // A replayed event and a different event id for the same sale are both no-ops.
    const replay = await app.inject({ method: 'POST', url: '/webhooks/stripe', payload: event });
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    const relayed = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      payload: { ...event, id: 'evt_big_2' },
    });
    expect(relayed.json()).toMatchObject({ duplicate: true, operationId: 'big-op-1' });
    expect(await store.listOperations(ACCOUNT, 20)).toHaveLength(1);
  });

  it('lets an operator settle a captured payment when the webhook was missed', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: ACCOUNT, amount: '100' },
    });
    const { orderId } = created.json() as { orderId: string };
    gateway.state = {
      providerIntentId: 'cs_big_1',
      status: 'succeeded',
      amountRaw: 100_000_000n,
      currency: 'CNY',
      metadata: { intentId: orderId, account: ACCOUNT },
      chargeId: 'pi_big_1',
    };

    const forbidden = await app.inject({
      method: 'POST', url: `/big-buy/orders/${orderId}/settle`,
    });
    expect(forbidden.statusCode).toBe(403);

    const settled = await app.inject({
      method: 'POST',
      url: `/big-buy/orders/${orderId}/settle`,
      headers: { 'x-bank-token': 'bank-secret' },
    });
    expect(settled.statusCode).toBe(200);
    expect(settled.json()).toMatchObject({ status: 'credited', operationId: 'big-op-1' });

    const again = await app.inject({
      method: 'POST',
      url: `/big-buy/orders/${orderId}/settle`,
      headers: { 'x-bank-token': 'bank-secret' },
    });
    expect(again.json()).toMatchObject({ status: 'duplicate', operationId: 'big-op-1' });
  });

  it('marks a refunded sale as risk state and does not pay it', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: ACCOUNT, amount: '100' },
    });
    const { orderId } = created.json() as { orderId: string };
    gateway.state = {
      providerIntentId: 'cs_big_1',
      status: 'succeeded',
      amountRaw: 100_000_000n,
      currency: 'CNY',
      metadata: { intentId: orderId, account: ACCOUNT },
      chargeId: 'pi_big_1',
    };
    await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      payload: { id: 'evt_paid', intentId: orderId },
    });

    gateway.state = { ...gateway.state, status: 'refunded' };
    const refund = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      payload: { id: 'evt_refund', intentId: orderId, type: 'charge.refunded' },
    });
    expect(refund.statusCode).toBe(200);

    const pay = vi.fn(async () => ({ txHash: 'tx-should-not-pay' }));
    const assets = withBigSaleAsset(DEFAULT_ASSETS, CONFIG);
    const result = await runOnce({
      store,
      assets,
      l1: { issue: vi.fn(), pay },
      treasury: { release: vi.fn() },
      verifyL1Payout: async () => true,
      bigSaleEnabled: true,
      now: () => '2026-01-01T00:00:00.000Z',
    });
    expect(result.failed).toBe(1);
    expect(pay).not.toHaveBeenCalled();
    expect((await store.getOperation('big-op-1'))?.error).toMatch(/refunded/);
  });
});

describe('automatic BIG payout execution', () => {
  async function paidOrder(): Promise<void> {
    const created = await app.inject({
      method: 'POST',
      url: '/big-buy/orders',
      payload: { account: ACCOUNT, amount: '100' },
    });
    const { orderId } = created.json() as { orderId: string };
    gateway.state = {
      providerIntentId: 'cs_big_1',
      status: 'succeeded',
      amountRaw: 100_000_000n,
      currency: 'CNY',
      metadata: { intentId: orderId, account: ACCOUNT },
      chargeId: 'pi_big_1',
    };
    await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      payload: { id: 'evt_exec', intentId: orderId },
    });
  }

  function executorOptions(over: Partial<Parameters<typeof runOnce>[0]> = {}) {
    return {
      store,
      assets: withBigSaleAsset(DEFAULT_ASSETS, CONFIG),
      l1: { issue: vi.fn(), pay: vi.fn(async () => ({ txHash: 'tx-big-pay' })) },
      treasury: { release: vi.fn() },
      verifyL1Payout: async () => true,
      bigSaleEnabled: true,
      now: () => '2026-01-01T00:00:00.000Z',
      ...over,
    };
  }

  it('pays native BIG once, verifies it, and completes without a ledger reserve', async () => {
    await paidOrder();
    const options = executorOptions();
    const result = await runOnce(options);
    expect(result).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect((options.l1.pay as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'big-sale', ACCOUNT, '10000000000', { operationId: 'big-op-1' },
    );
    expect(await store.getOperation('big-op-1')).toMatchObject({
      status: 'completed', payoutRef: 'tx-big-pay',
    });
    expect(await store.getReserve('big-sale')).toBeUndefined();
    const view = await app.inject({
      method: 'GET',
      url: `/big-buy/orders/big-order-1?account=${encodeURIComponent(ACCOUNT)}`,
    });
    expect(view.json()).toMatchObject({
      status: 'completed', payoutTxHash: 'tx-big-pay',
    });

    const again = await runOnce(options);
    expect(again.completed).toBe(0);
    expect((options.l1.pay as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it('records the payout hash and waits for confirmation without re-sending', async () => {
    await paidOrder();
    const options = executorOptions({ verifyL1Payout: async () => false });
    expect((await runOnce(options)).skipped).toBe(1);
    expect((await store.getOperation('big-op-1'))?.payoutRef).toBe('tx-big-pay');
    expect((await store.getOperation('big-op-1'))?.status).toBe('pending');

    const confirmed = await runOnce({
      ...options,
      verifyL1Payout: async () => true,
    });
    expect(confirmed.completed).toBe(1);
    expect((options.l1.pay as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it('does not pay when the sale record is missing or its account differs', async () => {
    await store.saveOperation({
      id: 'orphan', kind: 'big_buy', assetId: 'big-sale', account: ACCOUNT,
      amountRaw: '100000000', l1AmountRaw: '10000000000', status: 'pending',
      attempts: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const options = executorOptions();
    expect((await runOnce(options)).failed).toBe(1);
    expect((options.l1.pay as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((await store.getOperation('orphan'))?.error).toMatch(/record is missing/);
  });

  it('stays queued when the sale switch is off', async () => {
    await paidOrder();
    const options = executorOptions({ bigSaleEnabled: false });
    expect(await runOnce(options)).toEqual({ completed: 0, failed: 0, skipped: 0 });
    expect((options.l1.pay as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect((await store.getOperation('big-op-1'))?.status).toBe('pending');
  });
});

describe('BIG sale stale webhook protection', () => {
  it('keeps the operation link and status when an older snapshot is saved after capture', async () => {
    const created = await store.createBigSale({
      id: 'big-order-stale',
      account: ACCOUNT,
      provider: 'stripe',
      method: 'wechat_pay',
      currency: 'CNY',
      amountRaw: '100000000',
      bigAmountRaw: '10000000000',
      priceRawPerBig: '10000',
      status: 'requires_action',
      providerIntentId: 'cs_big_1',
      checkoutUrl: 'https://checkout.test/cs_big_1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const stale = { ...created.record };
    const credited = await store.completeBigSale({
      ...stale,
      status: 'paid',
      providerChargeId: 'pi_big_1',
      updatedAt: '2026-01-01T00:00:01.000Z',
    }, {
      id: 'big-op-stale', kind: 'big_buy', assetId: 'big-sale', account: ACCOUNT,
      amountRaw: '100000000', l1AmountRaw: '10000000000', status: 'pending',
      attempts: 0, createdAt: '2026-01-01T00:00:01.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    });
    expect(credited).toBe('credited');

    // A delayed expired/failed webhook read before capture must not downgrade
    // the sale or erase its operation/payment references.
    await store.saveBigSale({
      ...stale,
      status: 'failed',
      updatedAt: '2026-01-01T00:00:02.000Z',
    });
    const afterStale = await store.getBigSale('big-order-stale');
    expect(afterStale).toMatchObject({
      status: 'paid',
      operationId: 'big-op-stale',
      providerChargeId: 'pi_big_1',
      providerIntentId: 'cs_big_1',
    });

    // A genuine refund after capture still wins.
    await store.saveBigSale({
      ...stale,
      status: 'refunded',
      updatedAt: '2026-01-01T00:00:03.000Z',
    });
    expect((await store.getBigSale('big-order-stale'))?.status).toBe('refunded');
  });
});

// Keep the app closed after each describe's tests use it (closing happens per
// file; tests share the fresh app from beforeEach).
afterEach(async () => {
  await closeApp();
});
