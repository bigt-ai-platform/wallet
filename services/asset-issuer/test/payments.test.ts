import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_ASSETS } from '../src/config.js';
import { MemoryStore } from '../src/store.js';
import { buildServer } from '../src/server.js';
import { PaymentService } from '../src/payments/service.js';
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

const L1_A = '010102b1e43e2dee9359dd4b4cc5f08505cb5e78d2edc2eefb66674c970425433fa69d';
const L1_B = '0101028e2ae11dbd7daffb228ae713e3f8650c0debeeed07a4d1b64ca7a572ddcc18dc';
const USDC = (n: number) => BigInt(Math.round(n * 1_000_000)).toString();

class FakeStripe implements PaymentGateway {
  readonly id: PaymentProviderId = 'stripe';
  readonly methods: readonly PaymentMethod[] = ['card', 'google_pay', 'apple_pay', 'stripe'];
  calls = 0;
  retryableCapture = false;
  lastReturnUrl = '';
  lastCancelUrl = '';
  state: ProviderIntentState = {
    providerIntentId: 'cs_test_1',
    status: 'requires_action',
    amountRaw: 0n,
    currency: 'USD',
    metadata: {},
  };

  async createIntent(request: CreatePaymentIntent): Promise<CreatedPaymentIntent> {
    this.calls += 1;
    this.lastReturnUrl = request.returnUrl;
    this.lastCancelUrl = request.cancelUrl;
    this.state = {
      providerIntentId: 'cs_test_1',
      status: 'requires_action',
      amountRaw: request.chargeRaw ?? request.amountRaw,
      currency: 'USD',
      metadata: { intentId: request.intentId, account: request.account },
    };
    return {
      providerIntentId: 'cs_test_1',
      status: 'requires_action',
      checkoutUrl: 'https://checkout.test/cs_test_1',
    };
  }

  async getIntent(): Promise<ProviderIntentState> {
    return this.state;
  }

  async verifyWebhook(): Promise<ProviderEvent | null> {
    return null;
  }

  async refund(): Promise<{ refundId: string }> {
    return { refundId: 're_test_1' };
  }

  async verifyCapture(
    _providerIntentId: string,
    expected: ExpectedCapture,
  ): Promise<CaptureVerdict> {
    if (this.retryableCapture) {
      return { ok: false, retryable: true, reason: 'capture is not final yet' };
    }
    if (this.state.status !== 'succeeded') {
      return { ok: false, retryable: true, reason: `payment is ${this.state.status}` };
    }
    if (this.state.currency !== expected.currency) {
      return { ok: false, reason: 'wrong currency' };
    }
    if (this.state.amountRaw !== expected.amountRaw) {
      return { ok: false, reason: 'wrong amount' };
    }
    return { ok: true, chargeId: 'pi_test_1' };
  }
}

class FakeStripeWithWebhook extends FakeStripe {
  async verifyWebhook(
    rawBody: Uint8Array,
  ): Promise<ProviderEvent | null> {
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
      providerIntentId: 'cs_test_1',
      payload,
      signatureOk: true,
    };
  }
}

let app: FastifyInstance;
let store: MemoryStore;
let gateway: FakeStripeWithWebhook;
let payments: PaymentService;

beforeEach(async () => {
  store = new MemoryStore();
  gateway = new FakeStripeWithWebhook();
  payments = new PaymentService({
    store,
    assets: DEFAULT_ASSETS,
    gateways: [gateway],
    methods: [{
      method: 'card',
      provider: 'stripe',
      minRaw: 5_000_000n,
      maxRaw: 1_000_000_000n,
      feeBps: 290,
      instant: true,
    }],
    instantMaxRaw: 1_000_000_000n,
    instantAllowed: async () => true,
    returnUrl: 'https://wallet.test/deposit?status=return',
    cancelUrl: 'https://wallet.test/deposit?status=cancel',
  });
  app = buildServer({
    store,
    assets: DEFAULT_ASSETS,
    payments,
    bankToken: 'bank-secret',
  });
});

afterEach(async () => {
  await app.close();
});

describe('bank deposit references', () => {
  it('issues one open reference per account and reuses it', async () => {
    const first = await app.inject({
      method: 'POST', url: '/deposit-intents',
      payload: { assetId: 'usd', account: L1_A },
    });
    expect(first.statusCode).toBe(200);
    const body = first.json() as { reference: string; instructions: string };
    expect(body.reference).toMatch(/^USD-[0-9A-Z]{10}$/);
    expect(body.instructions).toContain('USD reserve');

    const second = await app.inject({
      method: 'POST', url: '/deposit-intents',
      payload: { assetId: 'usd', account: L1_A },
    });
    expect((second.json() as { reference: string }).reference).toBe(body.reference);

    const other = await app.inject({
      method: 'POST', url: '/deposit-intents',
      payload: { assetId: 'usd', account: L1_B },
    });
    expect((other.json() as { reference: string }).reference).not.toBe(body.reference);
  });

  it('credits a matched wire once and creates a deposit operation', async () => {
    const intent = await app.inject({
      method: 'POST', url: '/deposit-intents',
      payload: { assetId: 'usd', account: L1_A },
    });
    const reference = (intent.json() as { reference: string }).reference;

    const body = {
      assetId: 'usd',
      bankTxId: 'FED-2026-0001',
      reference,
      amount: '100.00',
      currency: 'USD',
    };
    const first = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'bank-secret' },
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const credited = first.json() as { status: string; operationId: string; account: string };
    expect(credited.status).toBe('credited');
    expect(credited.account).toBe(L1_A);

    expect((await store.getReserve('usd'))?.reserveRaw).toBe(100_000_000n);
    const op = await store.getOperation(credited.operationId);
    expect(op?.kind).toBe('deposit');
    expect(op?.ref).toEqual({ chain: 'bank:usd', txHash: 'FED-2026-0001', logIndex: 0 });
    expect((await store.getDepositIntent(reference))?.status).toBe('used');

    const replay = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'bank-secret' },
      payload: body,
    });
    expect((replay.json() as { status: string }).status).toBe('duplicate');
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(100_000_000n);
  });

  it('stores an unreferenced wire as unmatched and does not credit', async () => {
    const res = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'bank-secret' },
      payload: { assetId: 'usd', bankTxId: 'FED-2026-0002', amount: '50.00' },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { status: string }).status).toBe('unmatched');
    expect((await store.getReserve('usd'))?.reserveRaw ?? 0n).toBe(0n);
  });

  it('promotes an operator-matched unmatched wire instead of treating it as a duplicate', async () => {
    const intent = await app.inject({
      method: 'POST', url: '/deposit-intents',
      payload: { assetId: 'usd', account: L1_A },
    });
    const reference = (intent.json() as { reference: string }).reference;

    const unmatched = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'bank-secret' },
      payload: { assetId: 'usd', bankTxId: 'FED-2026-0004', amount: '75.00' },
    });
    expect((unmatched.json() as { status: string }).status).toBe('unmatched');

    const matched = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'bank-secret' },
      payload: { assetId: 'usd', bankTxId: 'FED-2026-0004', amount: '75.00', reference },
    });
    expect((matched.json() as { status: string }).status).toBe('credited');
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(75_000_000n);
  });

  it('rejects an invalid bank credential', async () => {
    const res = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'wrong' },
      payload: { assetId: 'usd', bankTxId: 'FED-2026-0003', amount: '50.00' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('instant payment intents', () => {
  it('does not mount the retired PayPal webhook', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/paypal',
      payload: { id: 'evt_legacy' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('creates a hosted-checkout intent with fee and net amount', async () => {
    const res = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: {
        assetId: 'usd',
        account: L1_A,
        amount: '100.00',
        method: 'card',
        idempotencyKey: 'client-1',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      intentId: string;
      amountRaw: string;
      feeRaw: string;
      netRaw: string;
      checkoutUrl: string;
      status: string;
    };
    expect(body.amountRaw).toBe(USDC(100));
    expect(body.feeRaw).toBe(USDC(2.9));
    expect(body.netRaw).toBe(USDC(97.1));
    expect(body.checkoutUrl).toBe('https://checkout.test/cs_test_1');
    expect(body.status).toBe('requires_action');
    expect(gateway.calls).toBe(1);

    const again = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: {
        assetId: 'usd',
        account: L1_A,
        amount: '100.00',
        method: 'card',
        idempotencyKey: 'client-1',
      },
    });
    expect((again.json() as { intentId: string }).intentId).toBe(body.intentId);
    expect(gateway.calls).toBe(1);
  });

  it('credits the net amount on a verified webhook and ignores a replay', async () => {
    const created = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
    });
    const intent = created.json() as { intentId: string };
    gateway.state = {
      ...gateway.state,
      status: 'succeeded',
      amountRaw: 100_000_000n,
      metadata: { intentId: intent.intentId, account: L1_A },
    };

    const event = { id: 'evt_1', intentId: intent.intentId, type: 'checkout.session.completed' };
    const first = await app.inject({
      method: 'POST', url: '/webhooks/stripe', payload: event,
    });
    expect(first.statusCode).toBe(200);
    expect((first.json() as { credited: boolean }).credited).toBe(true);
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(97_100_000n);

    const replay = await app.inject({
      method: 'POST', url: '/webhooks/stripe', payload: event,
    });
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(97_100_000n);

    const secondEvent = { ...event, id: 'evt_2' };
    const second = await app.inject({
      method: 'POST', url: '/webhooks/stripe', payload: secondEvent,
    });
    expect((second.json() as { duplicate: boolean }).duplicate).toBe(true);
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(97_100_000n);
  });

  it('adds the Stripe processing fee on top of the credit and verifies the gross capture', async () => {
    const feePayments = new PaymentService({
      store,
      assets: DEFAULT_ASSETS,
      gateways: [gateway],
      methods: [{
        method: 'card',
        provider: 'stripe',
        minRaw: 5_000_000n,
        maxRaw: 1_000_000_000n,
        feeBps: 290,
        providerFeeBps: 350,
        providerFeeFixedRaw: 300_000n,
        instant: true,
      }],
      instantMaxRaw: 1_000_000_000n,
      instantAllowed: async () => true,
      returnUrl: 'https://wallet.test/return',
      cancelUrl: 'https://wallet.test/cancel',
    });
    const feeApp = buildServer({
      store,
      assets: DEFAULT_ASSETS,
      payments: feePayments,
      bankToken: 'bank-secret',
    });
    try {
      const methods = await feeApp.inject({ method: 'GET', url: '/payment-methods?assetId=usd' });
      const card = (methods.json() as {
        methods: Array<{
          method: string;
          providerFeeBps: number;
          providerFeeFixedRaw: string;
        }>;
      }).methods.find((entry) => entry.method === 'card');
      expect(card).toMatchObject({
        providerFeeBps: 350,
        providerFeeFixedRaw: '300000',
      });

      const created = await feeApp.inject({
        method: 'POST',
        url: '/payment-intents',
        payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
      });
      expect(created.statusCode).toBe(200);
      const intent = created.json() as {
        intentId: string;
        amountRaw: string;
        feeRaw: string;
        providerFeeRaw: string;
        chargeRaw: string;
        netRaw: string;
      };
      expect(intent.amountRaw).toBe(USDC(100));
      expect(intent.feeRaw).toBe(USDC(2.9));
      expect(intent.providerFeeRaw).toBe(USDC(3.94));
      expect(intent.chargeRaw).toBe(USDC(103.94));
      expect(intent.netRaw).toBe(USDC(97.1));
      expect(gateway.state.amountRaw).toBe(103_940_000n);

      // A capture of only the credit (without the fee) is not accepted.
      gateway.state = {
        ...gateway.state,
        status: 'succeeded',
        amountRaw: 100_000_000n,
        metadata: { intentId: intent.intentId, account: L1_A },
      };
      const under = await feeApp.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: { id: 'evt_under', intentId: intent.intentId },
      });
      expect(under.statusCode).toBe(200);
      expect((under.json() as { ignored: boolean }).ignored).toBe(true);
      expect((await store.getReserve('usd'))?.reserveRaw ?? 0n).toBe(0n);

      gateway.state = {
        ...gateway.state,
        status: 'succeeded',
        amountRaw: 103_940_000n,
        metadata: { intentId: intent.intentId, account: L1_A },
      };
      const ok = await feeApp.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: { id: 'evt_gross', intentId: intent.intentId },
      });
      expect(ok.statusCode).toBe(200);
      expect((ok.json() as { credited: boolean }).credited).toBe(true);
      expect((await store.getReserve('usd'))?.reserveRaw).toBe(97_100_000n);
    } finally {
      await feeApp.close();
    }
  });

  it('allows a redelivery after a retryable provider failure', async () => {
    const created = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
    });
    const intent = created.json() as { intentId: string };
    gateway.state = {
      ...gateway.state,
      status: 'succeeded',
      amountRaw: 100_000_000n,
      metadata: { intentId: intent.intentId, account: L1_A },
    };
    gateway.retryableCapture = true;
    const event = { id: 'evt_retry', intentId: intent.intentId };
    const first = await app.inject({ method: 'POST', url: '/webhooks/stripe', payload: event });
    expect(first.statusCode).toBe(503);
    expect((await store.getReserve('usd'))?.reserveRaw ?? 0n).toBe(0n);

    gateway.retryableCapture = false;
    const second = await app.inject({ method: 'POST', url: '/webhooks/stripe', payload: event });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { credited: boolean }).credited).toBe(true);
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(97_100_000n);
  });

  it('records a refund after a successful credit without moving the ledger again', async () => {
    const created = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
    });
    const intent = created.json() as { intentId: string };
    gateway.state = {
      ...gateway.state,
      status: 'succeeded',
      amountRaw: 100_000_000n,
      metadata: { intentId: intent.intentId, account: L1_A },
    };
    await app.inject({
      method: 'POST', url: '/webhooks/stripe',
      payload: { id: 'evt_ok', intentId: intent.intentId },
    });
    const reserve = (await store.getReserve('usd'))?.reserveRaw;

    gateway.state = { ...gateway.state, status: 'refunded' };
    const refund = await app.inject({
      method: 'POST', url: '/webhooks/stripe',
      payload: { id: 'evt_refund', intentId: intent.intentId, type: 'charge.refunded' },
    });
    expect(refund.statusCode).toBe(200);
    const after = await app.inject({ method: 'GET', url: `/payment-intents/${intent.intentId}` });
    expect((after.json() as { status: string }).status).toBe('refunded');
    expect((await store.getReserve('usd'))?.reserveRaw).toBe(reserve);
  });

  it('does not credit a payment whose amount differs', async () => {
    const created = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
    });
    const intent = created.json() as { intentId: string };
    gateway.state = {
      ...gateway.state,
      status: 'succeeded',
      amountRaw: 101_000_000n,
      metadata: { intentId: intent.intentId, account: L1_A },
    };
    const res = await app.inject({
      method: 'POST', url: '/webhooks/stripe',
      payload: { id: 'evt_bad', intentId: intent.intentId },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { ignored: boolean }).ignored).toBe(true);
    expect((await store.getReserve('usd'))?.reserveRaw ?? 0n).toBe(0n);
  });

  it('holds a payment above the instant limit until an operator settles it', async () => {
    const delayed = new PaymentService({
      store,
      assets: DEFAULT_ASSETS,
      gateways: [gateway],
      methods: [{
        method: 'card',
        provider: 'stripe',
        minRaw: 5_000_000n,
        maxRaw: 1_000_000_000n,
        feeBps: 290,
        instant: true,
      }],
      instantMaxRaw: 50_000_000n,
      returnUrl: 'https://wallet.test/return',
      cancelUrl: 'https://wallet.test/cancel',
    });
    const delayedApp = buildServer({
      store,
      assets: DEFAULT_ASSETS,
      payments: delayed,
      bankToken: 'bank-secret',
    });
    try {
      const created = await delayedApp.inject({
        method: 'POST', url: '/payment-intents',
        payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
      });
      const intent = created.json() as { intentId: string };
      gateway.state = {
        ...gateway.state,
        status: 'succeeded',
        amountRaw: 100_000_000n,
        metadata: { intentId: intent.intentId, account: L1_A },
      };
      const webhook = await delayedApp.inject({
        method: 'POST', url: '/webhooks/stripe',
        payload: { id: 'evt_delayed', intentId: intent.intentId },
      });
      expect((webhook.json() as { ignored: boolean }).ignored).toBe(true);
      expect((await store.getReserve('usd'))?.reserveRaw ?? 0n).toBe(0n);

      const settled = await delayedApp.inject({
        method: 'POST', url: `/payment-intents/${intent.intentId}/settle`,
        headers: { 'x-bank-token': 'bank-secret' },
      });
      expect(settled.statusCode).toBe(200);
      expect((settled.json() as { status: string }).status).toBe('credited');
      expect((await store.getReserve('usd'))?.reserveRaw).toBe(97_100_000n);
    } finally {
      await delayedApp.close();
    }
  });

  it('lists bank and configured instant methods', async () => {
    const res = await app.inject({
      method: 'GET', url: '/payment-methods?assetId=usd',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { methods: Array<{ method: string; instant: boolean }> };
    expect(body.methods.map((entry) => entry.method)).toEqual(['bank', 'card']);
    expect(body.methods.find((entry) => entry.method === 'card')?.instant).toBe(true);
  });

  it('refuses instant methods on a non-bank asset and omits them from /assets', async () => {
    const methods = await app.inject({ method: 'GET', url: '/payment-methods?assetId=gold' });
    expect(methods.statusCode).toBe(200);
    expect((methods.json() as { methods: unknown[] }).methods).toEqual([]);

    const created = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: { assetId: 'gold', account: L1_A, amount: '100.00', method: 'card' },
    });
    expect(created.statusCode).toBe(400);
    expect((created.json() as { error: string }).error).toMatch(/no instant payment rail/);
    expect(gateway.calls).toBe(0);

    const assets = await app.inject({ method: 'GET', url: '/assets' });
    const gold = (assets.json() as {
      items: Array<{ assetId: string; depositMethods?: unknown[] }>;
    }).items.find((entry) => entry.assetId === 'gold');
    expect(gold?.depositMethods).toBe(undefined);
  });

  it('ignores client-supplied checkout return/cancel URLs', async () => {
    const res = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: {
        assetId: 'usd',
        account: L1_A,
        amount: '100.00',
        method: 'card',
        returnUrl: 'https://evil.test/return',
        cancelUrl: 'https://evil.test/cancel',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(gateway.lastReturnUrl).toBe('https://wallet.test/deposit?status=return');
    expect(gateway.lastCancelUrl).toBe('https://wallet.test/deposit?status=cancel');
  });

  it('filters deposit history by rail so USD-X card rows stay off the EVM page', async () => {
    const bankIntent = await app.inject({
      method: 'POST', url: '/deposit-intents',
      payload: { assetId: 'usd', account: L1_A },
    });
    const reference = (bankIntent.json() as { reference: string }).reference;
    const bank = await app.inject({
      method: 'POST', url: '/bank-deposits',
      headers: { 'x-bank-token': 'bank-secret' },
      payload: { assetId: 'usd', bankTxId: 'FED-FILTER-1', amount: '100.00', reference },
    });
    expect(bank.statusCode).toBe(200);

    const card = await app.inject({
      method: 'POST', url: '/payment-intents',
      payload: { assetId: 'usd', account: L1_A, amount: '100.00', method: 'card' },
    });
    const intentId = (card.json() as { intentId: string }).intentId;
    gateway.state = {
      ...gateway.state,
      status: 'succeeded',
      amountRaw: 100_000_000n,
      metadata: { intentId, account: L1_A },
    };
    await app.inject({
      method: 'POST', url: '/webhooks/stripe',
      payload: { id: 'evt_filter', intentId },
    });

    const all = await app.inject({
      method: 'GET', url: `/deposits?account=${L1_A}&assetId=usd`,
    });
    expect((all.json() as { items: unknown[] }).items).toHaveLength(2);

    const bankOnly = await app.inject({
      method: 'GET', url: `/deposits?account=${L1_A}&assetId=usd&chain=bank:usd`,
    });
    expect((bankOnly.json() as { items: Array<{ hash: string }> }).items.map((item) => item.hash))
      .toEqual(['FED-FILTER-1']);

    const evmOnly = await app.inject({
      method: 'GET', url: `/deposits?account=${L1_A}&assetId=usd&chain=ethereum`,
    });
    expect((evmOnly.json() as { items: unknown[] }).items).toEqual([]);
  });

  it('publishes the same deposit methods on /assets', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      items: Array<{ assetId: string; depositMethods?: Array<{ method: string }> }>;
    };
    const usd = body.items.find((entry) => entry.assetId === 'usd');
    expect(usd?.depositMethods?.map((entry) => entry.method)).toEqual(['bank', 'card']);
  });
});
