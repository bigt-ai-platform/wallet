/**
 * Payment-provider seam for the USD on-ramp.
 *
 * The issuer owns every provider secret and every webhook; the wallet only
 * receives a hosted-checkout URL. A provider implementation is deliberately
 * small: create an intent, re-read its authoritative state, verify a webhook
 * signature, refund, and prove a captured payment before the ledger mints.
 *
 * Amounts crossing this seam are 6-decimal USD raw values (`bigint` in code,
 * decimal strings in the store) unless the provider's own unit is called out.
 */

export type PaymentProviderId = 'stripe';
/** Presentment/ledger currency for a hosted-checkout payment. */
export type PaymentCurrency = 'USD' | 'CNY';

/**
 * UI/rail selected by the wallet. Google Pay/Apple Pay are Stripe wallets;
 * `stripe` is the generic hosted Checkout option, which can show any method
 * enabled on the Stripe account (including WeChat Pay/Alipay).
 */
export type PaymentMethod = 'card' | 'google_pay' | 'apple_pay' | 'stripe' | 'wechat_pay';

export type PaymentIntentStatus =
  | 'created'
  | 'requires_action'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'refunded'
  | 'disputed'
  | 'expired';

export interface PaymentIntentRecord {
  id: string;
  account: string;
  assetId: string;
  provider: PaymentProviderId;
  method: PaymentMethod;
  /** Total charged to the provider (USD, 6 dp). */
  amountRaw: string;
  /** Provider + platform fee (USD, 6 dp). */
  feeRaw: string;
  /** `amountRaw - feeRaw`, the USD-X minted. */
  netRaw: string;
  currency: 'USD';
  status: PaymentIntentStatus;
  providerIntentId?: string;
  providerChargeId?: string;
  checkoutUrl?: string;
  /** Client retry key; unique per account/asset. */
  idempotencyKey?: string;
  /** `true` when the intent is eligible for instant minting. */
  instant: boolean;
  metadata?: Record<string, string>;
  operationId?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  error?: string;
}

export interface DepositIntentRecord {
  reference: string;
  assetId: string;
  account: string;
  status: 'open' | 'used' | 'expired';
  createdAt: string;
  expiresAt?: string;
}

export interface BankDepositRecord {
  id: string;
  assetId: string;
  bankTxId: string;
  reference?: string;
  account?: string;
  amountRaw: string;
  currency: 'USD';
  valueDate?: string;
  senderName?: string;
  statementHash?: string;
  status: 'unmatched' | 'matched' | 'credited' | 'rejected';
  operationId?: string;
  createdAt: string;
}

export interface PaymentEventRecord {
  provider: PaymentProviderId;
  providerEventId: string;
  eventType: string;
  payload: unknown;
  signatureOk: boolean;
  receivedAt: string;
  processedAt?: string;
  error?: string;
}

/** Request to create a provider checkout for one intent. */
export interface CreatePaymentIntent {
  intentId: string;
  account: string;
  assetId: string;
  amountRaw: bigint;
  feeRaw: bigint;
  netRaw: bigint;
  currency: PaymentCurrency;
  method: PaymentMethod;
  returnUrl: string;
  cancelUrl: string;
  /** Hosted Checkout line-item label (defaults to `<CURRENCY> deposit <id>`). */
  productName?: string;
}

export interface CreatedPaymentIntent {
  providerIntentId: string;
  status: 'requires_action' | 'processing';
  checkoutUrl: string;
}

/**
 * The provider's authoritative state. `providerIntentId` is the provider's
 * session/order id; `chargeId` identifies the captured charge when it exists.
 */
export interface ProviderIntentState {
  providerIntentId: string;
  status: 'requires_action' | 'processing' | 'succeeded' | 'failed' | 'refunded' | 'disputed';
  /** Amount captured/charged, in 6-decimal USD raw. */
  amountRaw: bigint;
  currency: string;
  metadata: Record<string, string>;
  chargeId?: string;
  refundedRaw?: bigint;
  disputed?: boolean;
}

export interface ProviderEvent {
  provider: PaymentProviderId;
  eventId: string;
  type: string;
  /** Issuer intent id carried in provider metadata/custom_id. */
  intentId?: string;
  providerIntentId?: string;
  payload: unknown;
  signatureOk: boolean;
}

export interface ExpectedCapture {
  intentId: string;
  account: string;
  amountRaw: bigint;
  currency: PaymentCurrency;
}

export type CaptureVerdict =
  | { ok: true; chargeId: string; settledAt?: string }
  | { ok: false; reason: string; retryable?: boolean };

export interface PaymentGateway {
  readonly id: PaymentProviderId;
  readonly methods: readonly PaymentMethod[];
  createIntent(request: CreatePaymentIntent): Promise<CreatedPaymentIntent>;
  getIntent(providerIntentId: string): Promise<ProviderIntentState>;
  verifyWebhook(
    rawBody: Uint8Array,
    headers: Record<string, string | undefined>,
  ): Promise<ProviderEvent | null>;
  refund(providerIntentId: string, amountRaw: bigint, reason?: string): Promise<{ refundId: string }>;
  verifyCapture(
    providerIntentId: string,
    expected: ExpectedCapture,
  ): Promise<CaptureVerdict>;
}

/** Public shape returned by `POST /payment-intents` and `GET /payment-intents/:id`. */
export interface PaymentIntentView {
  intentId: string;
  account: string;
  assetId: string;
  provider: PaymentProviderId;
  method: PaymentMethod;
  amountRaw: string;
  feeRaw: string;
  netRaw: string;
  currency: 'USD';
  status: PaymentIntentStatus;
  checkoutUrl?: string;
  operationId?: string;
  expiresAt?: string;
  error?: string;
}

/**
 * Direct BIG sale paid through Stripe Checkout (WeChat Pay, CNY).
 *
 * This is a separate record from the USD on-ramp `payment_intents`: the payment
 * captures fiat for a fixed amount of native BIG, and the settlement worker
 * pays BIG from the issuer's L1 wallet. `paid` means Stripe captured the money
 * and the payout operation exists; the public view derives `completed`/`failed`
 * from that operation.
 */
export type BigSaleStatus =
  | 'created'
  | 'requires_action'
  | 'processing'
  | 'paid'
  | 'failed'
  | 'expired'
  | 'refunded'
  | 'disputed';

/** Monotonic sale status rule shared by both stores' `saveBigSale`. */
export function guardBigSaleStatus(
  current: BigSaleStatus,
  hasOperation: boolean,
  incoming: BigSaleStatus,
): BigSaleStatus {
  const risk = incoming === 'refunded' || incoming === 'disputed';
  if ((hasOperation || current === 'paid') && !risk && incoming !== 'paid') return current;
  if ((current === 'refunded' || current === 'disputed') && !risk) return current;
  return incoming;
}

export interface BigSaleRecord {
  id: string;
  /** EC (base58) L1 account the worker pays BIG to. */
  account: string;
  provider: PaymentProviderId;
  method: Extract<PaymentMethod, 'wechat_pay'>;
  currency: 'CNY';
  /** CNY 6-decimal raw charged to the buyer. */
  amountRaw: string;
  /** BIG 6-decimal raw delivered after capture. */
  bigAmountRaw: string;
  /** Snapshot of the CNY-per-BIG price (6-decimal raw per whole BIG). */
  priceRawPerBig: string;
  status: BigSaleStatus;
  providerIntentId?: string;
  providerChargeId?: string;
  checkoutUrl?: string;
  idempotencyKey?: string;
  operationId?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  error?: string;
}

export type BigSaleViewStatus =
  | BigSaleStatus
  | 'completed';

export interface BigSaleView {
  orderId: string;
  account: string;
  assetId: string;
  symbol: 'BIG';
  l1TokenId: 'bc';
  decimals: 6;
  provider: PaymentProviderId;
  method: Extract<PaymentMethod, 'wechat_pay'>;
  currency: 'CNY';
  amountRaw: string;
  amount: string;
  bigAmountRaw: string;
  bigAmount: string;
  priceRawPerBig: string;
  priceCnyPerBig: string;
  status: BigSaleViewStatus;
  checkoutUrl?: string;
  operationId?: string;
  payoutTxHash?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  error?: string;
}

export interface BigSaleConfigView {
  enabled: boolean;
  ready: boolean;
  symbol: 'BIG';
  assetId: string;
  l1TokenId: 'bc';
  decimals: 6;
  provider: PaymentProviderId;
  method: Extract<PaymentMethod, 'wechat_pay'>;
  currency: 'CNY';
  priceRawPerBig: string;
  priceCnyPerBig: string;
  minAmountRaw: string;
  maxAmountRaw: string;
  minAmount: string;
  maxAmount: string;
  reason?: string;
}

export function paymentIntentView(record: PaymentIntentRecord): PaymentIntentView {
  return {
    intentId: record.id,
    account: record.account,
    assetId: record.assetId,
    provider: record.provider,
    method: record.method,
    amountRaw: record.amountRaw,
    feeRaw: record.feeRaw,
    netRaw: record.netRaw,
    currency: record.currency,
    status: record.status,
    ...(record.checkoutUrl ? { checkoutUrl: record.checkoutUrl } : {}),
    ...(record.operationId ? { operationId: record.operationId } : {}),
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}
