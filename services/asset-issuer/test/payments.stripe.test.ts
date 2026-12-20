import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { paymentsConfigFromEnv } from '../src/payments/registry.js';
import { StripeGateway } from '../src/payments/stripe.js';

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

const WEBHOOK_SECRET = 'whsec_test';

describe('Stripe gateway', () => {
  it('configures the Stripe methods including the generic Stripe option, with no PayPal', () => {
    const config = paymentsConfigFromEnv({
      PAYMENTS_LIVE: '1',
      STRIPE_SECRET_KEY: 'sk_test',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    expect(config.gateways.map((gateway) => gateway.id)).toEqual(['stripe']);
    expect(config.methods.map((entry) => entry.method)).toEqual([
      'card', 'google_pay', 'apple_pay', 'stripe',
    ]);
    expect(config.methods.find((entry) => entry.method === 'stripe')?.provider).toBe('stripe');
  });

  it('creates a hosted Checkout Session in cents with the issuer intent metadata', async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const gateway = new StripeGateway(
      { secretKey: 'sk_test', webhookSecret: WEBHOOK_SECRET },
      async (url, init) => {
        captured = { url, init };
        return response({ id: 'cs_1', url: 'https://checkout.test/cs_1' });
      },
    );
    const result = await gateway.createIntent({
      intentId: 'pi_local_1',
      account: 'acct_1',
      assetId: 'usd',
      amountRaw: 100_000_000n,
      feeRaw: 2_900_000n,
      netRaw: 97_100_000n,
      currency: 'USD',
      method: 'google_pay',
      returnUrl: 'https://wallet.test/return',
      cancelUrl: 'https://wallet.test/cancel',
    });
    expect(result).toEqual({
      providerIntentId: 'cs_1',
      status: 'requires_action',
      checkoutUrl: 'https://checkout.test/cs_1',
    });
    const body = String(captured?.init?.body ?? '');
    expect(captured?.url).toContain('/v1/checkout/sessions');
    expect(body).toContain('unit_amount%5D=10000');
    expect(body).toContain('client_reference_id=pi_local_1');
    expect(body).toContain('metadata%5BintentId%5D=pi_local_1');
  });

  it('creates a WeChat Pay Checkout Session in CNY for a direct BIG sale', async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const gateway = new StripeGateway(
      { secretKey: 'sk_test', webhookSecret: WEBHOOK_SECRET },
      async (url, init) => {
        captured = { url, init };
        return response({ id: 'cs_big_1', url: 'https://checkout.test/cs_big_1' });
      },
    );
    const result = await gateway.createIntent({
      intentId: 'bigbuy_1',
      account: 'acct_1',
      assetId: 'big-sale',
      amountRaw: 100_000_000n, // 100 CNY = 10,000 fen
      feeRaw: 0n,
      netRaw: 100_000_000n,
      currency: 'CNY',
      method: 'wechat_pay',
      returnUrl: 'https://wallet.test/buy-big?status=return',
      cancelUrl: 'https://wallet.test/buy-big?status=cancel',
      productName: 'Buy BIG (10000 BIG)',
    });
    expect(result).toEqual({
      providerIntentId: 'cs_big_1',
      status: 'requires_action',
      checkoutUrl: 'https://checkout.test/cs_big_1',
    });
    const body = String(captured?.init?.body ?? '');
    expect(body).toContain('line_items%5B0%5D%5Bprice_data%5D%5Bcurrency%5D=cny');
    expect(body).toContain('line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=10000');
    expect(body).toContain('payment_method_types%5B0%5D=wechat_pay');
    expect(body).toContain('payment_method_options%5Bwechat_pay%5D%5Bclient%5D=web');
    expect(body).toContain('%5Bname%5D=Buy+BIG+%2810000+BIG%29');
    expect(body).toContain('metadata%5BintentId%5D=bigbuy_1');
  });

  it('verifies the Stripe signature and rejects a tampered body', async () => {
    const gateway = new StripeGateway(
      { secretKey: 'sk_test', webhookSecret: WEBHOOK_SECRET },
      async () => response({}),
    );
    const payload = JSON.stringify({
      id: 'evt_1',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', client_reference_id: 'pi_local_1', metadata: { intentId: 'pi_local_1' } } },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', WEBHOOK_SECRET)
      .update(`${timestamp}.${payload}`)
      .digest('hex');

    const event = await gateway.verifyWebhook(Buffer.from(payload), {
      'stripe-signature': `t=${timestamp},v1=${signature}`,
    });
    expect(event).toMatchObject({
      provider: 'stripe',
      eventId: 'evt_1',
      type: 'checkout.session.completed',
      intentId: 'pi_local_1',
      signatureOk: true,
    });

    const tampered = await gateway.verifyWebhook(Buffer.from(`${payload} `), {
      'stripe-signature': `t=${timestamp},v1=${signature}`,
    });
    expect(tampered).toBeNull();
  });

  it('maps a paid Checkout Session to a succeeded capture', async () => {
    const gateway = new StripeGateway(
      { secretKey: 'sk_test', webhookSecret: WEBHOOK_SECRET },
      async () => response({
        id: 'cs_1',
        status: 'complete',
        payment_status: 'paid',
        amount_total: 10000,
        currency: 'usd',
        client_reference_id: 'pi_local_1',
        metadata: { intentId: 'pi_local_1', account: 'acct_1' },
        payment_intent: {
          id: 'pi_1',
          status: 'succeeded',
          amount_received: 10000,
          currency: 'usd',
          latest_charge: { id: 'ch_1', refunded: false, disputed: false },
        },
      }),
    );
    const state = await gateway.getIntent('cs_1');
    expect(state.status).toBe('succeeded');
    expect(state.amountRaw).toBe(100_000_000n);
    expect(state.chargeId).toBe('pi_1');

    const ok = await gateway.verifyCapture('cs_1', {
      intentId: 'pi_local_1',
      account: 'acct_1',
      amountRaw: 100_000_000n,
      currency: 'USD',
    });
    expect(ok).toMatchObject({ ok: true, chargeId: 'pi_1' });

    const wrong = await gateway.verifyCapture('cs_1', {
      intentId: 'pi_local_1',
      account: 'acct_1',
      amountRaw: 99_000_000n,
      currency: 'USD',
    });
    expect(wrong.ok).toBe(false);
  });
});
