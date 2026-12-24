/**
 * Pure helpers for the direct BIG purchase screen (CNY -> native BIG, paid with
 * WeChat Pay through Stripe Checkout). The issuer is the authority for the
 * price, limits and order state; every field that can move money or decide a
 * payout is validated here before the UI offers the action.
 */

import { grossUpChargeRaw } from './paymentFees';

export type BigBuyStatus =
  | 'created'
  | 'requires_action'
  | 'processing'
  | 'paid'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'refunded'
  | 'disputed';

export interface BigBuyConfig {
  enabled: boolean;
  ready: boolean;
  assetId: string;
  /** CNY 6-decimal raw per whole BIG. */
  priceRawPerBig: bigint;
  minRaw: bigint;
  maxRaw: bigint;
  /** Stripe processing fee gross-up added on top and paid by the buyer. */
  feeBps: number;
  feeFixedRaw: bigint;
  reason?: string;
}

export interface BigBuyOrder {
  orderId: string;
  account: string;
  assetId: string;
  status: BigBuyStatus;
  /** CNY 6-decimal raw price of the BIG (before the provider fee). */
  amountRaw: bigint;
  /** CNY 6-decimal provider fee added on top. */
  feeRaw: bigint;
  /** CNY 6-decimal total charged by Stripe (amountRaw + feeRaw). */
  chargeRaw: bigint;
  /** BIG 6-decimal raw delivered. */
  bigAmountRaw: bigint;
  priceRawPerBig: bigint;
  checkoutUrl?: string;
  operationId?: string;
  payoutTxHash?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  error?: string;
}

const STATUSES: readonly BigBuyStatus[] = [
  'created', 'requires_action', 'processing', 'paid', 'completed',
  'failed', 'expired', 'refunded', 'disputed',
];

/** Statuses where the page should keep polling / offer reopening checkout. */
export const PENDING_BIG_BUY: readonly BigBuyStatus[] = [
  'created', 'requires_action', 'processing', 'paid',
];

/** Checkout can be reopened only before the payment is captured. */
export const CHECKOUT_OPEN_BIG_BUY: readonly BigBuyStatus[] = [
  'created', 'requires_action', 'processing',
];

function isStatus(value: unknown): value is BigBuyStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

function isBigIntString(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function positiveBigInt(value: unknown): bigint | null {
  if (!isBigIntString(value)) return null;
  const parsed = BigInt(value);
  return parsed > 0n ? parsed : null;
}

function nonNegativeBigInt(value: unknown): bigint | null {
  if (!isBigIntString(value)) return null;
  return BigInt(value);
}

/**
 * Normalize the issuer's `/big-buy/config`. Any mismatched token, currency or
 * provider refuses the whole row: the screen shows "unavailable" instead of
 * buying something other than native BIG.
 */
export function normalizeBigBuyConfig(raw: unknown): BigBuyConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  if (body.symbol !== 'BIG' || body.l1TokenId !== 'bc' || body.decimals !== 6) return null;
  if (body.provider !== 'stripe' || body.method !== 'wechat_pay' || body.currency !== 'CNY') return null;
  if (typeof body.assetId !== 'string' || !body.assetId.trim()) return null;
  if (typeof body.enabled !== 'boolean' || typeof body.ready !== 'boolean') return null;
  const priceRawPerBig = positiveBigInt(body.priceRawPerBig);
  const minRaw = positiveBigInt(body.minAmountRaw);
  const maxRaw = positiveBigInt(body.maxAmountRaw);
  if (priceRawPerBig === null || minRaw === null || maxRaw === null || minRaw > maxRaw) return null;
  const feeBps = body.feeBps === undefined ? 0 : body.feeBps;
  const feeFixedRaw = body.feeFixedRaw === undefined ? 0n : nonNegativeBigInt(body.feeFixedRaw);
  if (
    typeof feeBps !== 'number' ||
    !Number.isSafeInteger(feeBps) ||
    feeBps < 0 ||
    feeBps >= 10_000 ||
    feeFixedRaw === null
  ) {
    return null;
  }
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
  return {
    enabled: body.enabled,
    ready: body.ready && body.enabled,
    assetId: body.assetId.trim(),
    priceRawPerBig,
    minRaw,
    maxRaw,
    feeBps,
    feeFixedRaw,
    ...(reason ? { reason } : {}),
  };
}

/** Normalize one order from `/big-buy/orders` and `/big-buy/orders/:id`. */
export function normalizeBigBuyOrder(raw: unknown): BigBuyOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  if (typeof body.orderId !== 'string' || !body.orderId.trim()) return null;
  if (typeof body.account !== 'string' || !body.account.trim()) return null;
  if (typeof body.assetId !== 'string' || !body.assetId.trim()) return null;
  if (body.symbol !== 'BIG' || body.l1TokenId !== 'bc' || body.decimals !== 6) return null;
  if (body.provider !== 'stripe' || body.method !== 'wechat_pay' || body.currency !== 'CNY') return null;
  if (!isStatus(body.status)) return null;
  const amountRaw = positiveBigInt(body.amountRaw);
  const bigAmountRaw = positiveBigInt(body.bigAmountRaw);
  const priceRawPerBig = positiveBigInt(body.priceRawPerBig);
  const feeRaw = body.feeRaw === undefined ? 0n : nonNegativeBigInt(body.feeRaw);
  const chargeRaw = body.chargeRaw === undefined ? amountRaw : nonNegativeBigInt(body.chargeRaw);
  if (amountRaw === null || bigAmountRaw === null || priceRawPerBig === null) return null;
  if (feeRaw === null || chargeRaw === null) return null;
  if (typeof body.createdAt !== 'string' || typeof body.updatedAt !== 'string') return null;
  const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const checkoutUrl = optionalString(body.checkoutUrl);
  if (checkoutUrl && !/^https?:\/\//i.test(checkoutUrl)) return null;
  const operationId = optionalString(body.operationId);
  const payoutTxHash = optionalString(body.payoutTxHash);
  const expiresAt = optionalString(body.expiresAt);
  const error = optionalString(body.error);
  return {
    orderId: body.orderId.trim(),
    account: body.account.trim(),
    assetId: body.assetId.trim(),
    status: body.status,
    amountRaw,
    feeRaw,
    chargeRaw,
    bigAmountRaw,
    priceRawPerBig,
    ...(checkoutUrl ? { checkoutUrl } : {}),
    ...(operationId ? { operationId } : {}),
    ...(payoutTxHash ? { payoutTxHash } : {}),
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
    ...(expiresAt ? { expiresAt } : {}),
    ...(error ? { error } : {}),
  };
}

/** Normalize an order list, dropping malformed rows rather than crashing. */
export function normalizeBigBuyOrders(raw: unknown): BigBuyOrder[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => normalizeBigBuyOrder(item))
    .filter((item): item is BigBuyOrder => item !== null);
}

/** Parse a CNY display amount with at most 2 decimals into 6-decimal raw. */
export function parseBigBuyCny(value: string): bigint | null {
  const text = (value ?? '').trim();
  // Do not strip commas: a comma-decimal locale's `1,5` must not become 15.
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const raw = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  return raw > 0n ? raw : null;
}

/** Total CNY raw charged (price + grossed-up provider fee). */
export function bigBuyChargeRaw(amountRaw: bigint, config: BigBuyConfig): bigint {
  return grossUpChargeRaw(amountRaw, config.feeBps, config.feeFixedRaw);
}

/** Provider fee added on top of the CNY price. */
export function bigBuyFeeRaw(amountRaw: bigint, config: BigBuyConfig): bigint {
  return bigBuyChargeRaw(amountRaw, config) - amountRaw;
}

/** BIG raw to deliver for a CNY raw amount (floored to 6 decimals). */
export function quoteBigBuyBigRaw(amountRaw: bigint, priceRawPerBig: bigint): bigint | null {
  if (amountRaw <= 0n || priceRawPerBig <= 0n) return null;
  const bigRaw = (amountRaw * 1_000_000n) / priceRawPerBig;
  return bigRaw > 0n ? bigRaw : null;
}

export type BigBuyAmountError = 'invalid' | 'empty' | 'too-small' | 'too-large' | null;

export function bigBuyAmountError(
  amountRaw: bigint | null,
  config: BigBuyConfig,
): BigBuyAmountError {
  if (amountRaw === null) return 'invalid';
  if (amountRaw <= 0n) return 'empty';
  if (amountRaw < config.minRaw) return 'too-small';
  if (amountRaw > config.maxRaw) return 'too-large';
  return null;
}

export function isPendingBigBuy(status: BigBuyStatus): boolean {
  return (PENDING_BIG_BUY as readonly string[]).includes(status);
}

export function canReopenBigBuyCheckout(status: BigBuyStatus): boolean {
  return (CHECKOUT_OPEN_BIG_BUY as readonly string[]).includes(status);
}
