/**
 * Stripe hosted-checkout adapter.
 *
 * Only the issuer talks to Stripe. The wallet receives the Checkout Session URL
 * and never sees a secret key or card data. Google Pay / Apple Pay are wallet
 * methods shown by hosted Checkout when the Stripe account supports them; there
 * is no separate Google Pay merchant integration.
 *
 * Stripe amounts are integer cents. The ledger is 6-decimal raw, so conversion
 * goes through `amount.ts` and never through a float.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { centsToRaw, rawToCents } from './amount.js';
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
} from './types.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  /** Override only for tests/proxies. */
  apiBase?: string;
  /** Signature tolerance in seconds (default 300). */
  toleranceSec?: number;
}

interface StripeSession {
  id: string;
  object: string;
  url?: string | null;
  status?: string | null;
  payment_status?: string | null;
  amount_total?: number | null;
  amount_subtotal?: number | null;
  currency?: string | null;
  client_reference_id?: string | null;
  metadata?: Record<string, string> | null;
  payment_intent?: string | StripePaymentIntent | null;
  expires_at?: number | null;
}

interface StripePaymentIntent {
  id: string;
  status?: string;
  amount?: number;
  amount_received?: number;
  currency?: string;
  metadata?: Record<string, string> | null;
  latest_charge?: StripeCharge | string | null;
}

interface StripeCharge {
  id: string;
  amount?: number;
  currency?: string;
  refunded?: boolean;
  disputed?: boolean;
  amount_refunded?: number;
}

const STRIPE_API = 'https://api.stripe.com';

function formBody(params: Record<string, string | number | undefined>): string {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) body.set(key, String(value));
  }
  return body.toString();
}

async function stripeCall(
  cfg: StripeConfig,
  fetchImpl: FetchLike,
  path: string,
  init: RequestInit & { body?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${cfg.secretKey}`,
    ...(init.body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  return fetchImpl(`${cfg.apiBase ?? STRIPE_API}${path}`, { ...init, headers });
}

async function stripeJson<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`stripe ${what} ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return (await res.json()) as T;
}

function headerValue(
  headers: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function parseSignature(header: string | undefined): { timestamp: number; v1: string[] } | null {
  if (!header) return null;
  let timestamp = 0;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && value) timestamp = Number(value);
    if (key === 'v1' && value) v1.push(value);
  }
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || v1.length === 0) return null;
  return { timestamp, v1 };
}

function verifySignature(
  rawBody: Uint8Array,
  signature: string | undefined,
  secret: string,
  toleranceSec: number,
): boolean {
  const parsed = parseSignature(signature);
  if (!parsed) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > toleranceSec) return false;
  const payload = Buffer.from(rawBody);
  const signed = Buffer.concat([
    Buffer.from(`${parsed.timestamp}.`),
    payload,
  ]);
  const expected = createHmac('sha256', secret).update(signed).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return parsed.v1.some((candidate) => {
    const candidateBuf = Buffer.from(candidate, 'utf8');
    return candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf);
  });
}

function mapPaymentIntent(
  session: StripeSession,
  paymentIntent?: StripePaymentIntent | null,
): ProviderIntentState {
  const pi = paymentIntent ?? (typeof session.payment_intent === 'object' ? session.payment_intent : null);
  const charge = pi && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const amountCents = pi?.amount_received ?? pi?.amount ?? session.amount_total ?? 0;
  const currency = (pi?.currency ?? session.currency ?? 'usd').toUpperCase();
  const status = (() => {
    if (session.status === 'expired') return 'failed' as const;
    if (session.status === 'complete' && session.payment_status === 'paid') {
      if (charge?.disputed) return 'disputed' as const;
      if (charge?.refunded) return 'refunded' as const;
      if (pi?.status === 'succeeded' || !pi) return 'succeeded' as const;
      return 'processing' as const;
    }
    if (session.status === 'complete') return 'processing' as const;
    if (pi?.status === 'requires_action' || session.status === 'open') return 'requires_action' as const;
    if (pi?.status === 'processing') return 'processing' as const;
    return 'failed' as const;
  })();
  return {
    providerIntentId: session.id,
    status,
    amountRaw: centsToRaw(BigInt(Math.max(0, amountCents))),
    currency,
    metadata: {
      ...(session.metadata ?? {}),
      ...(session.client_reference_id ? { intentId: session.client_reference_id } : {}),
      ...(pi?.metadata ?? {}),
    },
    ...(pi?.id ? { chargeId: pi.id } : {}),
    ...(charge?.amount_refunded ? { refundedRaw: centsToRaw(BigInt(charge.amount_refunded)) } : {}),
    ...(charge?.disputed ? { disputed: true } : {}),
  };
}

export class StripeGateway implements PaymentGateway {
  readonly id: PaymentProviderId = 'stripe';
  readonly methods: readonly PaymentMethod[] = ['card', 'google_pay', 'apple_pay', 'stripe', 'wechat_pay'];

  constructor(
    private readonly cfg: StripeConfig,
    private readonly fetchImpl: FetchLike = fetch as FetchLike,
  ) {}

  async createIntent(request: CreatePaymentIntent): Promise<CreatedPaymentIntent> {
    const cents = rawToCents(request.chargeRaw);
    const baseCents = rawToCents(request.amountRaw);
    const providerFeeCents = cents - baseCents;
    const currency = request.currency.toLowerCase();
    const params: Record<string, string | number | undefined> = {
      mode: 'payment',
      success_url: request.returnUrl,
      cancel_url: request.cancelUrl,
      client_reference_id: request.intentId,
      'metadata[intentId]': request.intentId,
      'metadata[account]': request.account,
      'metadata[assetId]': request.assetId,
      'metadata[method]': request.method,
      ...(request.method === 'wechat_pay'
        // WeChat Pay is restricted to the wallet, matching the direct BIG buy
        // screen. Stripe's Checkout guide also requires the web client option
        // so the hosted page renders the WeChat QR/redirect flow. Generic
        // `stripe` deliberately leaves the list open so the hosted page can
        // show any method enabled on the account.
        ? {
          'payment_method_types[0]': 'wechat_pay',
          'payment_method_options[wechat_pay][client]': 'web',
        }
        : {}),
      'line_items[0][quantity]': 1,
      'line_items[0][price_data][currency]': currency,
      'line_items[0][price_data][unit_amount]': baseCents.toString(),
      'line_items[0][price_data][product_data][name]':
        request.productName ?? `${request.currency} deposit ${request.intentId}`,
      ...(providerFeeCents > 0
        // Added on top of the deposit/price so the customer sees the Stripe
        // fee as its own line; the total still equals `chargeRaw`.
        ? {
          'line_items[1][quantity]': 1,
          'line_items[1][price_data][currency]': currency,
          'line_items[1][price_data][unit_amount]': providerFeeCents.toString(),
          'line_items[1][price_data][product_data][name]': 'Stripe processing fee',
        }
        : {}),
      'payment_intent_data[metadata][intentId]': request.intentId,
      'payment_intent_data[metadata][account]': request.account,
      'payment_intent_data[metadata][assetId]': request.assetId,
      'payment_intent_data[metadata][method]': request.method,
    };
    const res = await stripeCall(this.cfg, this.fetchImpl, '/v1/checkout/sessions', {
      method: 'POST',
      body: formBody(params),
    });
    const session = await stripeJson<StripeSession>(res, 'checkout session');
    if (!session.id || !session.url) throw new Error('stripe checkout session missing id/url');
    return {
      providerIntentId: session.id,
      status: 'requires_action',
      checkoutUrl: session.url,
    };
  }

  async getIntent(providerIntentId: string): Promise<ProviderIntentState> {
    const res = await stripeCall(
      this.cfg,
      this.fetchImpl,
      `/v1/checkout/sessions/${encodeURIComponent(providerIntentId)}`
        + '?expand[]=payment_intent.latest_charge&expand[]=payment_intent.payment_method',
      { method: 'GET' },
    );
    const session = await stripeJson<StripeSession>(res, 'checkout session read');
    return mapPaymentIntent(session);
  }

  async verifyWebhook(
    rawBody: Uint8Array,
    headers: Record<string, string | undefined>,
  ): Promise<ProviderEvent | null> {
    const signature = headerValue(headers, 'stripe-signature');
    if (!verifySignature(rawBody, signature, this.cfg.webhookSecret, this.cfg.toleranceSec ?? 300)) {
      return null;
    }
    let payload: {
      id?: string;
      type?: string;
      data?: { object?: Record<string, unknown> };
    };
    try {
      payload = JSON.parse(Buffer.from(rawBody).toString('utf8')) as typeof payload;
    } catch {
      return null;
    }
    if (!payload.id || !payload.type) return null;
    const object = payload.data?.object ?? {};
    const metadata = (object.metadata ?? {}) as Record<string, string>;
    const clientReference = typeof object.client_reference_id === 'string'
      ? object.client_reference_id
      : undefined;
    // Checkout events identify a session; PaymentIntent/Charge/Dispute events
    // identify their own object. Use the PaymentIntent id for the latter (a
    // dispute names the charge, but the ledger stores the PaymentIntent as the
    // provider charge reference).
    const paymentIntent = typeof object.payment_intent === 'string'
      ? object.payment_intent
      : undefined;
    const providerIntentId = payload.type.startsWith('checkout.session')
      ? (typeof object.id === 'string' ? object.id : undefined)
      : (paymentIntent ?? (typeof object.id === 'string' ? object.id : undefined));
    const intentId = metadata.intentId ?? clientReference;
    return {
      provider: 'stripe',
      eventId: payload.id,
      type: payload.type,
      ...(intentId ? { intentId } : {}),
      ...(providerIntentId ? { providerIntentId } : {}),
      payload,
      signatureOk: true,
    };
  }

  async refund(providerIntentId: string, amountRaw: bigint, reason?: string): Promise<{ refundId: string }> {
    // A Checkout Session is not refundable directly; resolve its PaymentIntent.
    const state = await this.getIntent(providerIntentId);
    if (!state.chargeId) throw new Error('stripe no captured payment to refund');
    const params: Record<string, string | number | undefined> = {
      payment_intent: state.chargeId,
      amount: rawToCents(amountRaw).toString(),
      ...(reason ? { reason } : {}),
    };
    const res = await stripeCall(this.cfg, this.fetchImpl, '/v1/refunds', {
      method: 'POST',
      body: formBody(params),
    });
    const refund = await stripeJson<{ id?: string }>(res, 'refund');
    if (!refund.id) throw new Error('stripe refund missing id');
    return { refundId: refund.id };
  }

  async verifyCapture(
    providerIntentId: string,
    expected: ExpectedCapture,
  ): Promise<CaptureVerdict> {
    let state: ProviderIntentState;
    try {
      state = await this.getIntent(providerIntentId);
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (state.status !== 'succeeded') {
      return { ok: false, retryable: true, reason: `payment is ${state.status}` };
    }
    if (state.currency !== expected.currency) {
      return { ok: false, reason: `currency is ${state.currency}, expected ${expected.currency}` };
    }
    if (state.amountRaw !== expected.amountRaw) {
      return { ok: false, reason: `amount is ${state.amountRaw}, expected ${expected.amountRaw}` };
    }
    if (state.metadata.intentId && state.metadata.intentId !== expected.intentId) {
      return { ok: false, reason: 'payment belongs to another intent' };
    }
    if (state.metadata.account && state.metadata.account !== expected.account) {
      return { ok: false, reason: 'payment belongs to another account' };
    }
    if (state.disputed) return { ok: false, reason: 'payment is disputed' };
    if (state.refundedRaw && state.refundedRaw > 0n) {
      return { ok: false, reason: 'payment is refunded' };
    }
    if (!state.chargeId) {
      return { ok: false, retryable: true, reason: 'payment has no captured charge yet' };
    }
    return { ok: true, chargeId: state.chargeId };
  }
}

export function stripeGatewayFromEnv(
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike = fetch as FetchLike,
): StripeGateway | undefined {
  const secretKey = env.STRIPE_SECRET_KEY?.trim();
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secretKey || !webhookSecret) return undefined;
  return new StripeGateway({ secretKey, webhookSecret }, fetchImpl);
}
