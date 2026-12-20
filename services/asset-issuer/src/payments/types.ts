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

/**
 * UI/rail selected by the wallet. Google Pay/Apple Pay are Stripe wallets;
 * `stripe` is the generic hosted Checkout option, which can show any method
 * enabled on the Stripe account (including WeChat Pay/Alipay).
 */
export type PaymentMethod = 'card' | 'google_pay' | 'apple_pay' | 'stripe';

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
  currency: 'USD';
  method: PaymentMethod;
  returnUrl: string;
  cancelUrl: string;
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
  currency: 'USD';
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
