/**
 * PayPal Orders v2 adapter (hosted checkout + server-side capture).
 *
 * This is the same REST surface as `services/p2p-verify/src/paypal.ts` (OAuth,
 * capture lookup, webhook signature verification), extended with order creation
 * and capture for the issuer on-ramp. It is kept self-contained so the issuer
 * does not depend on the mobile-verification package; a later refactor can
 * extract the shared client.
 *
 * Amounts are PayPal decimal strings; every conversion goes through
 * `amount.ts` and never through a float.
 */

import { parseProviderDecimal } from './amount.js';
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

export interface PayPalConfig {
  clientId: string;
  secret: string;
  mode: 'sandbox' | 'live';
  webhookId?: string;
  /** Override only for tests/proxies. */
  apiBase?: string;
}

interface PayPalLink {
  href?: string;
  rel?: string;
  method?: string;
}

interface PayPalOrder {
  id: string;
  status?: string;
  purchase_units?: Array<{
    custom_id?: string;
    reference_id?: string;
    amount?: { currency_code?: string; value?: string };
    payments?: {
      captures?: Array<{
        id: string;
        status?: string;
        custom_id?: string;
        amount?: { currency_code?: string; value?: string };
      }>;
    };
  }>;
  links?: PayPalLink[];
}

interface PayPalCapture {
  id: string;
  status?: string;
  custom_id?: string;
  amount?: { currency_code?: string; value?: string };
  create_time?: string;
}

function apiBase(cfg: PayPalConfig): string {
  return cfg.apiBase ?? (cfg.mode === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com');
}

async function call(
  cfg: PayPalConfig,
  fetchImpl: FetchLike,
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<Response> {
  const { token, ...rest } = init;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...((rest.headers as Record<string, string>) ?? {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetchImpl(`${apiBase(cfg)}${path}`, { ...rest, headers });
}

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`paypal ${what} ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return (await res.json()) as T;
}

export async function paypalAccessToken(
  cfg: PayPalConfig,
  fetchImpl: FetchLike = fetch as FetchLike,
): Promise<string> {
  const basic = Buffer.from(`${cfg.clientId}:${cfg.secret}`).toString('base64');
  const res = await fetchImpl(`${apiBase(cfg)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`paypal token ${res.status}`);
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error('paypal token missing access_token');
  return data.access_token;
}

async function createOrder(
  cfg: PayPalConfig,
  fetchImpl: FetchLike,
  request: CreatePaymentIntent,
): Promise<PayPalOrder> {
  const token = await paypalAccessToken(cfg, fetchImpl);
  const amount = request.amountRaw;
  const value = `${amount / 1_000_000n}.${(amount % 1_000_000n).toString().padStart(6, '0').slice(0, 2)}`;
  const res = await call(cfg, fetchImpl, '/v2/checkout/orders', {
    method: 'POST',
    token,
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: request.intentId,
        custom_id: request.intentId,
        description: `USD deposit ${request.intentId}`,
        amount: { currency_code: 'USD', value },
      }],
      application_context: {
        brand_name: 'Bigt-Ai Wallet',
        user_action: 'PAY_NOW',
        return_url: request.returnUrl,
        cancel_url: request.cancelUrl,
      },
    }),
  });
  return json<PayPalOrder>(res, 'create order');
}

async function readOrder(
  cfg: PayPalConfig,
  fetchImpl: FetchLike,
  orderId: string,
): Promise<PayPalOrder> {
  const token = await paypalAccessToken(cfg, fetchImpl);
  const res = await call(cfg, fetchImpl, `/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    method: 'GET',
    token,
  });
  return json<PayPalOrder>(res, 'read order');
}

async function captureOrder(
  cfg: PayPalConfig,
  fetchImpl: FetchLike,
  orderId: string,
): Promise<PayPalCapture | undefined> {
  const token = await paypalAccessToken(cfg, fetchImpl);
  const res = await call(cfg, fetchImpl, `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
    method: 'POST',
    token,
    body: JSON.stringify({}),
  });
  // A repeat capture is an error; fall back to reading the existing capture.
  if (!res.ok) return undefined;
  const order = await res.json() as PayPalOrder;
  return order.purchase_units?.[0]?.payments?.captures?.[0];
}

async function getCapture(
  cfg: PayPalConfig,
  fetchImpl: FetchLike,
  captureId: string,
): Promise<PayPalCapture | undefined> {
  const token = await paypalAccessToken(cfg, fetchImpl);
  const res = await call(cfg, fetchImpl, `/v2/payments/captures/${encodeURIComponent(captureId)}`, {
    method: 'GET',
    token,
  });
  if (!res.ok) return undefined;
  return (await res.json()) as PayPalCapture;
}

function approveLink(order: PayPalOrder): string | undefined {
  return order.links?.find((link) => link.rel === 'approve' || link.rel === 'payer-action')?.href;
}

function orderState(
  order: PayPalOrder,
  capture?: PayPalCapture,
): ProviderIntentState {
  const unit = order.purchase_units?.[0];
  const status = (() => {
    if (order.status === 'COMPLETED' && capture?.status === 'COMPLETED') return 'succeeded' as const;
    if (order.status === 'APPROVED') return 'processing' as const;
    if (order.status === 'CREATED' || order.status === 'PAYER_ACTION_REQUIRED') return 'requires_action' as const;
    if (order.status === 'VOIDED' || order.status === 'EXPIRED') return 'failed' as const;
    return 'processing' as const;
  })();
  const amount = capture?.amount?.value ?? unit?.amount?.value ?? '0';
  return {
    providerIntentId: order.id,
    status,
    amountRaw: parseProviderDecimal(amount),
    currency: (capture?.amount?.currency_code ?? unit?.amount?.currency_code ?? 'USD').toUpperCase(),
    metadata: {
      ...(unit?.custom_id ? { intentId: unit.custom_id } : {}),
    },
    ...(capture?.id ? { chargeId: capture.id } : {}),
  };
}

export async function verifyPaypalWebhookSignature(
  cfg: PayPalConfig,
  headers: Record<string, string | undefined>,
  webhookEvent: unknown,
  fetchImpl: FetchLike = fetch as FetchLike,
): Promise<boolean> {
  if (!cfg.webhookId) return false;
  const h = (name: string) => headers[name]?.trim() || headers[name.toLowerCase()]?.trim() || '';
  const authAlgo = h('paypal-auth-algo');
  const certUrl = h('paypal-cert-url');
  const transmissionId = h('paypal-transmission-id');
  const transmissionTime = h('paypal-transmission-time');
  if (!authAlgo || !certUrl || !transmissionId || !transmissionTime) return false;
  try {
    const token = await paypalAccessToken(cfg, fetchImpl);
    const res = await call(cfg, fetchImpl, '/v1/notifications/verify-webhook-signature', {
      method: 'POST',
      token,
      body: JSON.stringify({
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_time: transmissionTime,
        webhook_id: cfg.webhookId,
        webhook_event: webhookEvent,
      }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { verification_status?: string };
    return data.verification_status === 'SUCCESS';
  } catch {
    return false;
  }
}

export async function verifyPaypalCapture(
  cfg: PayPalConfig,
  captureId: string,
  expected: { amountRaw: bigint; currency: 'USD' },
  fetchImpl: FetchLike = fetch as FetchLike,
): Promise<{ ok: boolean; reason?: string; capture?: PayPalCapture }> {
  const capture = await getCapture(cfg, fetchImpl, captureId);
  if (!capture) return { ok: false, reason: 'capture not found' };
  if (capture.status !== 'COMPLETED') {
    return { ok: false, reason: `capture is ${capture.status}`, capture };
  }
  const amount = parseProviderDecimal(capture.amount?.value ?? '0');
  if (amount !== expected.amountRaw) {
    return { ok: false, reason: `amount is ${amount}, expected ${expected.amountRaw}`, capture };
  }
  if ((capture.amount?.currency_code ?? '').toUpperCase() !== expected.currency) {
    return { ok: false, reason: `currency is ${capture.amount?.currency_code}`, capture };
  }
  return { ok: true, capture };
}

export class PayPalGateway implements PaymentGateway {
  readonly id: PaymentProviderId = 'paypal';
  readonly methods: readonly PaymentMethod[] = ['paypal'];

  constructor(
    private readonly cfg: PayPalConfig,
    private readonly fetchImpl: FetchLike = fetch as FetchLike,
  ) {}

  async createIntent(request: CreatePaymentIntent): Promise<CreatedPaymentIntent> {
    const order = await createOrder(this.cfg, this.fetchImpl, request);
    const url = approveLink(order);
    if (!order.id || !url) throw new Error('paypal order missing id/approve link');
    return {
      providerIntentId: order.id,
      status: 'requires_action',
      checkoutUrl: url,
    };
  }

  async getIntent(providerIntentId: string): Promise<ProviderIntentState> {
    let order = await readOrder(this.cfg, this.fetchImpl, providerIntentId);
    let capture = order.purchase_units?.[0]?.payments?.captures?.[0];
    // Capture server-side as soon as the payer approved. A repeated call after
    // capture returns the existing capture (or a read fallback).
    if (order.status === 'APPROVED' && !capture) {
      capture = await captureOrder(this.cfg, this.fetchImpl, providerIntentId);
      order = await readOrder(this.cfg, this.fetchImpl, providerIntentId);
      capture = capture ?? order.purchase_units?.[0]?.payments?.captures?.[0];
    }
    return orderState(order, capture);
  }

  async verifyWebhook(
    rawBody: Uint8Array,
    headers: Record<string, string | undefined>,
  ): Promise<ProviderEvent | null> {
    let payload: {
      id?: string;
      event_type?: string;
      resource?: Record<string, unknown>;
    };
    try {
      payload = JSON.parse(Buffer.from(rawBody).toString('utf8')) as typeof payload;
    } catch {
      return null;
    }
    if (!payload.id || !payload.event_type) return null;
    const ok = await verifyPaypalWebhookSignature(this.cfg, headers, payload, this.fetchImpl);
    if (!ok) return null;
    const resource = payload.resource ?? {};
    const resourceId = typeof resource.id === 'string' ? resource.id : undefined;
    const customId = typeof resource.custom_id === 'string'
      ? resource.custom_id
      : (Array.isArray(resource.purchase_units)
        ? (resource.purchase_units[0] as { custom_id?: string } | undefined)?.custom_id
        : undefined);
    return {
      provider: 'paypal',
      eventId: payload.id,
      type: payload.event_type,
      ...(customId ? { intentId: customId } : {}),
      ...(resourceId ? { providerIntentId: resourceId } : {}),
      payload,
      signatureOk: true,
    };
  }

  async refund(providerIntentId: string, amountRaw: bigint, reason?: string): Promise<{ refundId: string }> {
    const state = await this.getIntent(providerIntentId);
    if (!state.chargeId) throw new Error('paypal no captured payment to refund');
    const token = await paypalAccessToken(this.cfg, this.fetchImpl);
    const value = `${amountRaw / 1_000_000n}.${(amountRaw % 1_000_000n).toString().padStart(6, '0').slice(0, 2)}`;
    const res = await call(
      this.cfg,
      this.fetchImpl,
      `/v2/payments/captures/${encodeURIComponent(state.chargeId)}/refund`,
      {
        method: 'POST',
        token,
        body: JSON.stringify({
          amount: { currency_code: 'USD', value },
          ...(reason ? { note_to_payer: reason.slice(0, 255) } : {}),
        }),
      },
    );
    const refund = await json<{ id?: string }>(res, 'refund');
    if (!refund.id) throw new Error('paypal refund missing id');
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
    if (state.status !== 'succeeded' || !state.chargeId) {
      return { ok: false, retryable: true, reason: `payment is ${state.status}` };
    }
    if (state.metadata.intentId && state.metadata.intentId !== expected.intentId) {
      return { ok: false, reason: 'payment belongs to another intent' };
    }
    const verified = await verifyPaypalCapture(
      this.cfg,
      state.chargeId,
      { amountRaw: expected.amountRaw, currency: expected.currency },
      this.fetchImpl,
    );
    if (!verified.ok) return { ok: false, reason: verified.reason ?? 'capture not verified' };
    return { ok: true, chargeId: state.chargeId };
  }
}

export function paypalGatewayFromEnv(
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike = fetch as FetchLike,
): PayPalGateway | undefined {
  const clientId = env.PAYPAL_CLIENT_ID?.trim();
  const secret = env.PAYPAL_SECRET?.trim();
  if (!clientId || !secret) return undefined;
  const mode = env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
  const webhookId = env.PAYPAL_WEBHOOK_ID?.trim();
  return new PayPalGateway({ clientId, secret, mode, ...(webhookId ? { webhookId } : {}) }, fetchImpl);
}
