/**
 * Bank and instant-payment intake for USD-X.
 *
 * The service owns the issuer-side state machine:
 *   - a server-issued bank reference, matched to a statement line;
 *   - a hosted-checkout intent, verified by re-reading the provider before any
 *     ledger write;
 *   - one atomic `deposit` operation per successful payment, so the existing
 *     mint executor (reserve → issue → pay) is unchanged.
 *
 * It never signs, never holds a provider secret in the wallet, and never trusts
 * a browser return URL.
 */

import { randomBytes } from 'node:crypto';
import type { AssetConfig } from '../config.js';
import type { Operation } from '../domain.js';
import type { Store } from '../store.js';
import { feeFromBps, grossUpChargeRaw, parseUsd6, rawToCents } from './amount.js';
import type {
  DepositIntentRecord,
  PaymentGateway,
  PaymentIntentRecord,
  PaymentIntentStatus,
  PaymentIntentView,
  PaymentMethod,
  ProviderEvent,
} from './types.js';
import { paymentIntentView } from './types.js';

const REFERENCE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export class PaymentError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

export interface PaymentMethodView {
  method: 'bank' | PaymentMethod;
  provider: 'bank' | PaymentIntentRecord['provider'];
  instant: boolean;
  minRaw: string;
  maxRaw: string;
  feeBps: number;
  /** Provider fee surcharge added on top of the deposit amount. */
  providerFeeBps: number;
  providerFeeFixedRaw: string;
}

export interface BigSaleWebhookHandler {
  handleWebhookEvent(event: ProviderEvent): Promise<{
    duplicate?: boolean;
    ignored?: boolean;
    credited?: boolean;
    operationId?: string;
  }>;
}

export interface PaymentServiceOptions {
  store: Store;
  assets: AssetConfig[];
  gateways: PaymentGateway[];
  methods: Array<{
    method: PaymentMethod;
    provider: PaymentIntentRecord['provider'];
    minRaw: bigint;
    maxRaw: bigint;
    feeBps: number;
    providerFeeBps?: number;
    providerFeeFixedRaw?: bigint;
    instant: boolean;
  }>;
  instantMaxRaw: bigint;
  bankMinRaw?: bigint;
  bankMaxRaw?: bigint;
  returnUrl: string;
  cancelUrl: string;
  now?: () => string;
  newId?: () => string;
  /** Reference prefix; defaults to the asset `referencePrefix`/symbol. */
  referencePrefix?: (asset: AssetConfig) => string;
  /**
   * Optional KYC gate. The default allows all methods so a Test deployment can
   * exercise the flow; production should wire `account_kyc` (or a provider).
   */
  instantAllowed?: (account: string, assetId: string, amountRaw: bigint) => Promise<boolean>;
  /**
   * Direct BIG sale webhook handler. The Stripe endpoint is shared; an event
   * whose intent id is not a USD `payment_intents` row is routed here after
   * signature verification and duplicate-event recording.
   */
  bigSales?: BigSaleWebhookHandler;
}

function referenceFor(asset: AssetConfig, prefix?: (asset: AssetConfig) => string): string {
  const base = (prefix?.(asset) ?? asset.referencePrefix ?? asset.symbol)
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 4) || 'USD';
  const bytes = randomBytes(10);
  let suffix = '';
  for (const byte of bytes) suffix += REFERENCE_ALPHABET[byte % REFERENCE_ALPHABET.length];
  return `${base}-${suffix.slice(0, 10)}`;
}

function statusFromProvider(status: string): PaymentIntentStatus {
  switch (status) {
    case 'requires_action': return 'requires_action';
    case 'processing': return 'processing';
    case 'succeeded': return 'succeeded';
    case 'failed': return 'failed';
    case 'refunded': return 'refunded';
    case 'disputed': return 'disputed';
    default: return 'processing';
  }
}

export class PaymentService {
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly gateways = new Map<string, PaymentGateway>();

  constructor(private readonly options: PaymentServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => `pay_${Math.random().toString(36).slice(2, 12)}`);
    for (const gateway of options.gateways) this.gateways.set(gateway.id, gateway);
  }

  private asset(assetId: string): AssetConfig {
    const asset = this.options.assets.find(
      (candidate) => candidate.assetId.toLowerCase() === assetId.trim().toLowerCase(),
    );
    if (!asset || !asset.enabled) throw new PaymentError(404, `unknown or disabled asset: ${assetId}`);
    return asset;
  }

  private methodConfig(method: string) {
    const config = this.options.methods.find((entry) => entry.method === method);
    if (!config) throw new PaymentError(400, `payment method is not enabled: ${method}`);
    if (!this.gateways.has(config.provider)) {
      throw new PaymentError(503, `payment provider is not configured: ${config.provider}`);
    }
    return config;
  }

  private requireInstantAmount(amountRaw: bigint): void {
    if (amountRaw % 10_000n !== 0n) {
      throw new PaymentError(400, 'USD amount must have at most 2 decimal places');
    }
  }

  /** Bank reference, stable for the open (asset, account) pair. */
  async createDepositIntent(input: { assetId: string; account: string }): Promise<DepositIntentRecord> {
    const asset = this.asset(input.assetId);
    if (asset.depositKind !== 'bank') {
      throw new PaymentError(400, `asset ${asset.assetId} has no bank deposit rail`);
    }
    const account = input.account.trim();
    if (!account) throw new PaymentError(400, 'account is required');

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const reference = referenceFor(asset, this.options.referencePrefix);
      const existing = await this.options.store.getDepositIntent(reference);
      if (existing) continue;
      const record: DepositIntentRecord = {
        reference,
        assetId: asset.assetId,
        account,
        status: 'open',
        createdAt: this.now(),
      };
      return this.options.store.createDepositIntent(record);
    }
    throw new PaymentError(500, 'could not allocate a unique bank reference');
  }

  /**
   * Operator bank-line intake. A matched line credits the reserve and creates
   * the pending deposit in one write; an unmatched line is stored for review and
   * changes nothing.
   */
  async creditBankDeposit(input: {
    assetId: string;
    bankTxId: string;
    amount: string;
    reference?: string;
    account?: string;
    currency?: string;
    valueDate?: string;
    senderName?: string;
    statementHash?: string;
  }): Promise<{ status: 'credited' | 'unmatched' | 'duplicate'; operationId?: string; account?: string }> {
    const asset = this.asset(input.assetId);
    if (asset.depositKind !== 'bank') {
      throw new PaymentError(400, `asset ${asset.assetId} has no bank deposit rail`);
    }
    const bankTxId = input.bankTxId?.trim();
    if (!bankTxId) throw new PaymentError(400, 'bankTxId is required');
    const amountRaw = parseUsd6(input.amount);
    this.requireInstantAmount(amountRaw);
    const currency = (input.currency ?? 'USD').toUpperCase();
    if (currency !== 'USD') throw new PaymentError(400, 'only USD bank deposits are accepted');

    // A re-imported statement line is a duplicate, even after the reference it
    // used has been consumed. An `unmatched` row is the exception: the operator
    // is now supplying the account/reference that matches it.
    const existing = await this.options.store.getBankDeposit(asset.assetId, bankTxId);
    if (existing && (existing.status === 'credited' || existing.status === 'rejected')) {
      return {
        status: 'duplicate',
        ...(existing.operationId ? { operationId: existing.operationId } : {}),
        ...(existing.account ? { account: existing.account } : {}),
      };
    }

    let account = input.account?.trim() || existing?.account || undefined;
    const referenceText = input.reference?.trim() || existing?.reference;
    let reference: DepositIntentRecord | undefined;
    if (referenceText) {
      reference = await this.options.store.getDepositIntent(referenceText);
      if (!reference || reference.assetId !== asset.assetId) {
        throw new PaymentError(404, `unknown bank reference: ${input.reference}`);
      }
      if (reference.status !== 'open') {
        throw new PaymentError(409, `bank reference is ${reference.status}`);
      }
      if (account && account !== reference.account) {
        throw new PaymentError(400, 'reference belongs to another account');
      }
      account = reference.account;
    }

    const record = (status: 'unmatched' | 'matched' | 'credited') => ({
      id: this.newId(),
      assetId: asset.assetId,
      bankTxId,
      ...(reference ? { reference: reference.reference } : {}),
      ...(account ? { account } : {}),
      amountRaw: amountRaw.toString(),
      currency: 'USD' as const,
      ...(input.valueDate ? { valueDate: input.valueDate } : {}),
      ...(input.senderName ? { senderName: input.senderName } : {}),
      ...(input.statementHash ? { statementHash: input.statementHash } : {}),
      status,
      createdAt: this.now(),
    });

    if (!account) {
      const inserted = await this.options.store.putBankDeposit(record('unmatched'));
      return { status: inserted ? 'unmatched' : 'duplicate' };
    }

    const op: Operation = {
      id: this.newId(),
      kind: 'deposit',
      assetId: asset.assetId,
      account,
      amountRaw: amountRaw.toString(),
      l1AmountRaw: amountRaw.toString(),
      status: 'pending',
      ref: { chain: 'bank:usd', txHash: bankTxId, logIndex: 0 },
      ...(reference ? { externalRef: reference.reference } : {}),
      attempts: 0,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    const result = await this.options.store.creditBankDeposit(
      record('credited'),
      op,
      { assetId: asset.assetId, reserveDeltaRaw: amountRaw, dustDeltaRaw: 0n },
    );
    if (result === 'duplicate') return { status: 'duplicate' };
    if (reference) {
      await this.options.store.markDepositIntentUsed(reference.reference);
    }
    return { status: 'credited', operationId: op.id, account };
  }

  async createPaymentIntent(input: {
    assetId: string;
    account: string;
    amount: string;
    method: string;
    idempotencyKey?: string;
    returnUrl?: string;
    cancelUrl?: string;
  }): Promise<PaymentIntentView> {
    const asset = this.asset(input.assetId);
    if (asset.depositKind !== 'bank') {
      throw new PaymentError(400, `asset ${asset.assetId} has no instant payment rail`);
    }
    const account = input.account.trim();
    if (!account) throw new PaymentError(400, 'account is required');
    const config = this.methodConfig(input.method);
    const amountRaw = parseUsd6(input.amount);
    this.requireInstantAmount(amountRaw);
    if (amountRaw < config.minRaw || amountRaw > config.maxRaw) {
      throw new PaymentError(
        400,
        `amount must be between ${config.minRaw} and ${config.maxRaw} USD raw units`,
      );
    }
    const feeRaw = feeFromBps(amountRaw, config.feeBps);
    const netRaw = amountRaw - feeRaw;
    if (netRaw <= 0n) throw new PaymentError(400, 'fee leaves no amount to mint');
    // The provider (Stripe) processing fee is grossed up and added on top of
    // the credit amount, so the customer pays it and the issuer still receives
    // the full `amountRaw` from the provider.
    const providerFeeRaw = grossUpChargeRaw(
      amountRaw,
      config.providerFeeBps ?? 0,
      config.providerFeeFixedRaw ?? 0n,
    ) - amountRaw;
    const chargeRaw = amountRaw + providerFeeRaw;

    // Fail closed: without a KYC/risk hook a captured payment stays
    // `processing` and an operator confirms settlement before the ledger mints.
    const instant = config.instant
      && amountRaw <= this.options.instantMaxRaw
      && (this.options.instantAllowed
        ? await this.options.instantAllowed(account, asset.assetId, amountRaw)
        : false);

    const now = this.now();
    const record: PaymentIntentRecord = {
      id: this.newId(),
      account,
      assetId: asset.assetId,
      provider: config.provider,
      method: config.method,
      amountRaw: amountRaw.toString(),
      feeRaw: feeRaw.toString(),
      providerFeeRaw: providerFeeRaw.toString(),
      chargeRaw: chargeRaw.toString(),
      netRaw: netRaw.toString(),
      currency: 'USD',
      status: 'created',
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey.trim() } : {}),
      instant,
      metadata: { account, assetId: asset.assetId, method: config.method },
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.options.store.createPaymentIntent(record);
    if (!created.created) return paymentIntentView(created.record);

    const gateway = this.gateways.get(config.provider);
    if (!gateway) throw new PaymentError(503, `payment provider is not configured: ${config.provider}`);
    try {
      const intent = await gateway.createIntent({
        intentId: record.id,
        account,
        assetId: asset.assetId,
        amountRaw,
        chargeRaw,
        feeRaw,
        netRaw,
        currency: 'USD',
        method: config.method as PaymentMethod,
        returnUrl: input.returnUrl?.trim() || this.options.returnUrl,
        cancelUrl: input.cancelUrl?.trim() || this.options.cancelUrl,
      });
      const updated: PaymentIntentRecord = {
        ...record,
        status: intent.status,
        providerIntentId: intent.providerIntentId,
        checkoutUrl: intent.checkoutUrl,
        updatedAt: this.now(),
      };
      await this.options.store.savePaymentIntent(updated);
      return paymentIntentView(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.options.store.savePaymentIntent({
        ...record,
        status: 'failed',
        error: message,
        updatedAt: this.now(),
      });
      throw new PaymentError(502, `could not start ${config.provider} checkout: ${message}`);
    }
  }

  async getPaymentIntent(id: string): Promise<PaymentIntentView> {
    const record = await this.options.store.getPaymentIntent(id);
    if (!record) throw new PaymentError(404, 'payment intent not found');
    return paymentIntentView(record);
  }

  async refund(id: string, amountRaw?: bigint): Promise<{ refundId: string }> {
    const record = await this.options.store.getPaymentIntent(id);
    if (!record) throw new PaymentError(404, 'payment intent not found');
    if (record.status !== 'succeeded') {
      throw new PaymentError(409, 'only a succeeded payment can be refunded');
    }
    const gateway = this.gateways.get(record.provider);
    const providerIntentId = record.providerIntentId;
    if (!gateway || !providerIntentId) {
      throw new PaymentError(503, 'payment provider is not configured');
    }
    const amount = amountRaw ?? BigInt(record.netRaw);
    const result = await gateway.refund(providerIntentId, amount, 'operator refund');
    await this.options.store.savePaymentIntent({
      ...record,
      status: 'refunded',
      updatedAt: this.now(),
    });
    return result;
  }

  /**
   * Webhook intake. The event is stored before processing, the provider is
   * re-read for its authoritative state, and a ledger credit happens only once.
   * A transient provider failure throws a retryable error so the provider
   * re-delivers the event.
   */
  async handleWebhook(
    providerId: PaymentIntentRecord['provider'],
    rawBody: Uint8Array,
    headers: Record<string, string | undefined>,
  ): Promise<{ duplicate?: boolean; ignored?: boolean; credited?: boolean; operationId?: string }> {
    const gateway = this.gateways.get(providerId);
    if (!gateway) throw new PaymentError(404, 'unknown payment provider');
    const event = await gateway.verifyWebhook(rawBody, headers);
    if (!event) throw new PaymentError(400, 'invalid provider signature or payload');
    const inserted = await this.options.store.recordPaymentEvent({
      provider: providerId,
      providerEventId: event.eventId,
      eventType: event.type,
      payload: event.payload,
      signatureOk: true,
      receivedAt: this.now(),
    });
    if (!inserted) {
      // A retryable failure leaves the event unprocessed so the provider's
      // redelivery can be processed. Only a completed event is a true duplicate.
      const prior = await this.options.store.getPaymentEvent(providerId, event.eventId);
      if (prior?.processedAt) return { duplicate: true };
    }

    const intent = event.intentId
      ? await this.options.store.getPaymentIntent(event.intentId)
      : event.providerIntentId
        ? await this.options.store.findPaymentIntentByProvider(providerId, event.providerIntentId)
        : undefined;
    if (!intent) {
      if (this.options.bigSales) {
        try {
          const result = await this.options.bigSales.handleWebhookEvent(event);
          await this.options.store.markPaymentEventProcessed(providerId, event.eventId);
          return result;
        } catch (error) {
          if (error instanceof PaymentError) throw error;
          const message = error instanceof Error ? error.message : String(error);
          throw new PaymentError(503, `big sale provider state could not be verified: ${message}`, true);
        }
      }
      await this.options.store.markPaymentEventProcessed(providerId, event.eventId, 'unknown intent');
      return { ignored: true };
    }
    const riskEvent = /refund|dispute|denied|cancel/i.test(event.type);
    // A refund/dispute can arrive after a successful credit and must still be
    // reflected. A plain replay of the success event is a duplicate.
    if (intent.status === 'succeeded' && intent.operationId && !riskEvent) {
      await this.options.store.markPaymentEventProcessed(providerId, event.eventId);
      return { duplicate: true, operationId: intent.operationId };
    }
    const providerIntentId = intent.providerIntentId ?? event.providerIntentId;
    if (!providerIntentId) {
      await this.options.store.markPaymentEventProcessed(providerId, event.eventId, 'intent has no provider id');
      return { ignored: true };
    }

    try {
      const state = await gateway.getIntent(providerIntentId);
      if (state.status !== 'succeeded') {
        await this.options.store.savePaymentIntent({
          ...intent,
          status: statusFromProvider(state.status),
          providerChargeId: state.chargeId ?? intent.providerChargeId,
          updatedAt: this.now(),
        });
        await this.options.store.markPaymentEventProcessed(providerId, event.eventId);
        return { ignored: true };
      }
      const verdict = await gateway.verifyCapture(providerIntentId, {
        intentId: intent.id,
        account: intent.account,
        amountRaw: BigInt(intent.chargeRaw ?? intent.amountRaw),
        currency: 'USD',
      });
      if (!verdict.ok) {
        if (verdict.retryable) {
          // Leave the event unprocessed; a redelivery must be allowed to retry.
          throw new PaymentError(503, `payment not final: ${verdict.reason}`, true);
        }
        await this.options.store.markPaymentEventProcessed(providerId, event.eventId, verdict.reason);
        await this.options.store.savePaymentIntent({
          ...intent,
          status: 'disputed',
          error: verdict.reason,
          updatedAt: this.now(),
        });
        return { ignored: true };
      }

      // Large/risky payments are captured but not minted until the operator
      // confirms the provider settlement. This is the safe fallback when the
      // pre-funded instant float does not cover the payment.
      if (!intent.instant) {
        await this.options.store.savePaymentIntent({
          ...intent,
          status: 'processing',
          providerChargeId: verdict.chargeId,
          updatedAt: this.now(),
        });
        await this.options.store.markPaymentEventProcessed(providerId, event.eventId);
        return { ignored: true };
      }

      const credited = await this.creditCaptured(intent, verdict.chargeId);
      await this.options.store.markPaymentEventProcessed(providerId, event.eventId);
      return credited;
    } catch (error) {
      if (error instanceof PaymentError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // Do not mark the event processed: the provider may redeliver after the
      // outage and the same event must be allowed to retry.
      throw new PaymentError(503, `provider state could not be verified: ${message}`, true);
    }
  }

  /**
   * Operator confirmation of a delayed payment (above the instant limit, or a
   * risk/manual-review row). The provider capture is re-verified before the
   * ledger is written, exactly like the webhook path.
   */
  async settleDelayed(id: string): Promise<{ status: 'credited' | 'duplicate'; operationId?: string }> {
    const intent = await this.options.store.getPaymentIntent(id);
    if (!intent) throw new PaymentError(404, 'payment intent not found');
    if (intent.operationId) return { status: 'duplicate', operationId: intent.operationId };
    if (intent.status !== 'processing') {
      throw new PaymentError(409, `payment is ${intent.status}, not processing`);
    }
    const gateway = this.gateways.get(intent.provider);
    if (!gateway || !intent.providerIntentId) {
      throw new PaymentError(503, 'payment provider is not configured');
    }
    const state = await gateway.getIntent(intent.providerIntentId);
    if (state.status !== 'succeeded') {
      throw new PaymentError(409, `payment is ${state.status} at the provider`);
    }
    const verdict = await gateway.verifyCapture(intent.providerIntentId, {
      intentId: intent.id,
      account: intent.account,
      amountRaw: BigInt(intent.chargeRaw ?? intent.amountRaw),
      currency: 'USD',
    });
    if (!verdict.ok) throw new PaymentError(409, verdict.reason, verdict.retryable === true);
    const credited = await this.creditCaptured(
      { ...intent, providerChargeId: verdict.chargeId },
      verdict.chargeId,
    );
    return credited.credited
      ? { status: 'credited', operationId: credited.operationId }
      : { status: 'duplicate', ...(credited.operationId ? { operationId: credited.operationId } : {}) };
  }

  private async creditCaptured(
    intent: PaymentIntentRecord,
    chargeId: string,
  ): Promise<{ credited: boolean; operationId?: string; duplicate?: boolean }> {
    const netRaw = BigInt(intent.netRaw);
    const op: Operation = {
      id: this.newId(),
      kind: 'deposit',
      assetId: intent.assetId,
      account: intent.account,
      amountRaw: netRaw.toString(),
      l1AmountRaw: netRaw.toString(),
      status: 'pending',
      ref: { chain: intent.provider, txHash: intent.providerIntentId ?? chargeId, logIndex: 0 },
      externalRef: intent.id,
      attempts: 0,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    const credited = await this.options.store.creditPaymentDeposit(
      { ...intent, providerChargeId: chargeId, updatedAt: this.now() },
      op,
      { assetId: intent.assetId, reserveDeltaRaw: netRaw, dustDeltaRaw: 0n },
    );
    return credited === 'credited'
      ? { credited: true, operationId: op.id }
      : { credited: false, duplicate: true, ...(intent.operationId ? { operationId: intent.operationId } : {}) };
  }

  async paymentMethods(assetId: string): Promise<PaymentMethodView[]> {
    const asset = this.asset(assetId);
    // Bank/card/Stripe all fund the same fiat on-ramp asset. Advertising card
    // or Stripe on another asset let a caller buy gold/eth with USD; fail
    // closed rather than treating any asset as a bank asset.
    if (asset.depositKind !== 'bank') return [];
    const methods: PaymentMethodView[] = [];
    if (asset.depositKind === 'bank') {
      methods.push({
        method: 'bank',
        provider: 'bank',
        instant: false,
        minRaw: (this.options.bankMinRaw ?? 5_000_000n).toString(),
        maxRaw: (this.options.bankMaxRaw ?? 1_000_000_000n).toString(),
        feeBps: 0,
        providerFeeBps: 0,
        providerFeeFixedRaw: '0',
      });
    }
    for (const config of this.options.methods) {
      if (!this.gateways.has(config.provider)) continue;
      methods.push({
        method: config.method,
        provider: config.provider,
        instant: config.instant,
        minRaw: config.minRaw.toString(),
        maxRaw: config.maxRaw.toString(),
        feeBps: config.feeBps,
        providerFeeBps: config.providerFeeBps ?? 0,
        providerFeeFixedRaw: (config.providerFeeFixedRaw ?? 0n).toString(),
      });
    }
    return methods;
  }
}
