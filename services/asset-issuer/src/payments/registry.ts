/**
 * Provider wiring for the issuer.
 *
 * A provider is advertised only when it is configured and the operator has set
 * `PAYMENTS_LIVE=1`. The payment service always fails closed: an unconfigured
 * provider is absent from `/payment-methods`, and a webhook it cannot verify is
 * rejected.
 */

import { paypalGatewayFromEnv, type FetchLike, type PayPalGateway } from './paypal.js';
import { stripeGatewayFromEnv, type StripeGateway } from './stripe.js';
import type { PaymentMethod, PaymentProviderId } from './types.js';

export type AnyPaymentGateway = StripeGateway | PayPalGateway;

export interface PaymentMethodConfig {
  method: PaymentMethod;
  provider: PaymentProviderId;
  minRaw: bigint;
  maxRaw: bigint;
  feeBps: number;
  instant: boolean;
}

export interface PaymentsConfig {
  live: boolean;
  gateways: AnyPaymentGateway[];
  methods: PaymentMethodConfig[];
  /** Independent hard ceiling for an instant mint. */
  instantMaxRaw: bigint;
  bankMinRaw: bigint;
  bankMaxRaw: bigint;
  returnUrl: string;
  cancelUrl: string;
}

const DEFAULT_METHODS: Array<Omit<PaymentMethodConfig, 'minRaw' | 'maxRaw'>> = [
  { method: 'card', provider: 'stripe', feeBps: 290, instant: true },
  { method: 'google_pay', provider: 'stripe', feeBps: 290, instant: true },
  { method: 'apple_pay', provider: 'stripe', feeBps: 290, instant: true },
  { method: 'paypal', provider: 'paypal', feeBps: 350, instant: true },
];

function rawEnv(env: NodeJS.ProcessEnv, name: string, fallback: string): bigint {
  const raw = (env[name] ?? fallback).trim();
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer in smallest units`);
  return BigInt(raw);
}

function bpsEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? String(fallback)).trim();
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new Error(`${name} must be an integer between 0 and 10000`);
  }
  return value;
}

export function paymentsConfigFromEnv(
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike = fetch as FetchLike,
): PaymentsConfig {
  const live = env.PAYMENTS_LIVE === '1';
  const gateways: AnyPaymentGateway[] = [];
  if (live) {
    const stripe = stripeGatewayFromEnv(env, fetchImpl);
    if (stripe) gateways.push(stripe);
    const paypal = paypalGatewayFromEnv(env, fetchImpl);
    if (paypal) gateways.push(paypal);
  }

  const enabled = new Set(gateways.map((gateway) => gateway.id));
  const min = rawEnv(env, 'PAYMENT_MIN_RAW', '5000000'); // $5
  const max = rawEnv(env, 'PAYMENT_MAX_RAW', '1000000000'); // $1,000
  const instantMax = rawEnv(env, 'PAYMENT_INSTANT_MAX_RAW', max.toString());
  const methods = DEFAULT_METHODS
    .filter((method) => enabled.has(method.provider))
    .map((method) => ({
      ...method,
      feeBps: bpsEnv(env, `PAYMENT_FEE_BPS_${method.method.toUpperCase()}`, method.feeBps),
      minRaw: min,
      maxRaw: max,
    }));
  const returnUrl = (env.PAYMENT_RETURN_URL ?? 'https://wallet.bigt.ai/usd-deposit?status=return').trim();
  const cancelUrl = (env.PAYMENT_CANCEL_URL ?? 'https://wallet.bigt.ai/usd-deposit?status=cancel').trim();
  return {
    live,
    gateways,
    methods,
    instantMaxRaw: instantMax,
    bankMinRaw: min,
    bankMaxRaw: max,
    returnUrl,
    cancelUrl,
  };
}
