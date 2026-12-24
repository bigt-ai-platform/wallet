/**
 * Direct BIG purchase: buyer pays CNY with WeChat Pay through Stripe Checkout,
 * and the issuer's L1 settlement worker pays native BIG to the buyer's L1
 * account after Stripe confirms the capture.
 *
 * This is deliberately separate from the USD on-ramp (`payment_intents`): the
 * money buys a fixed amount of native BIG, not a USD-X deposit, and the payout
 * is an L1 transfer from the issuer's BIG float (no reserve/supply ledger
 * effect). The order row is the payment evidence; the executor re-checks it
 * before signing, then verifies the confirmed L1 output before completing.
 */

import type { AssetConfig } from '../config.js';
import { formatAmount, type Operation } from '../domain.js';
import type { Store } from '../store.js';
import { formatCny6, grossUpChargeRaw, parseCny6 } from './amount.js';
import { PaymentError } from './service.js';
import type {
  BigSaleConfigView,
  BigSaleRecord,
  BigSaleView,
  BigSaleViewStatus,
  PaymentGateway,
  ProviderEvent,
} from './types.js';

export interface BigSaleConfig {
  enabled: boolean;
  /** Internal asset id for BIG-sale operations (never listed in `/assets`). */
  assetId: string;
  /** CNY 6-decimal raw per whole BIG (e.g. 0.01 CNY = 10_000n). */
  priceRawPerBig: bigint;
  /** CNY 6-decimal raw; must be a whole number of fen (2 decimals). */
  minAmountRaw: bigint;
  maxAmountRaw: bigint;
  /** Stripe processing fee grossed up and added on top, paid by the buyer. */
  feeBps: number;
  feeFixedRaw: bigint;
  returnUrl: string;
  cancelUrl: string;
}

const DEFAULT_PRICE_CNY = '0.01';
const DEFAULT_MIN_CNY = '1';
const DEFAULT_MAX_CNY = '10000';
// Covers Stripe's WeChat Pay EUR fee (3% + EUR 0.25) plus the 2% CNY->EUR
// conversion, expressed in CNY: 5% + CNY 2.00. Override with BIG_SALE_FEE_BPS /
// BIG_SALE_FEE_FIXED_CNY (0/0 absorbs the fee).
const DEFAULT_FEE_BPS = 500;
const DEFAULT_FEE_FIXED_CNY = '2';
const DEFAULT_RETURN_URL = 'https://wallet.bigt.ai/buy-big?status=return';
const DEFAULT_CANCEL_URL = 'https://wallet.bigt.ai/buy-big?status=cancel';

function feeBpsEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? String(fallback)).trim();
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    throw new Error(`${name} must be an integer between 0 and 10000`);
  }
  if (value === 10_000) throw new Error(`${name} must be less than 10000`);
  return value;
}

function cny6Env(env: NodeJS.ProcessEnv, name: string, fallback: string): bigint {
  const raw = (env[name] ?? fallback).trim();
  try {
    return parseCny6(raw);
  } catch {
    throw new Error(`${name} must be a positive CNY decimal with at most 6 decimals`);
  }
}

/** Like `cny6Env` but allows 0 (a disabled fixed fee). */
function nonNegativeCny6Env(env: NodeJS.ProcessEnv, name: string, fallback: string): bigint {
  const raw = (env[name] ?? fallback).trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(raw)) {
    throw new Error(`${name} must be a non-negative CNY decimal with at most 6 decimals`);
  }
  const [whole, fraction = ''] = raw.split('.');
  const padded = `${fraction}${'0'.repeat(6 - fraction.length)}`;
  return BigInt(whole) * 1_000_000n + BigInt(padded || '0');
}

/** Parse the direct-sale env config. Invalid values fail startup, never guess. */
export function bigSaleConfigFromEnv(env: NodeJS.ProcessEnv): BigSaleConfig {
  const rawEnabled = (env.BIG_SALE_ENABLED ?? '0').trim();
  if (rawEnabled !== '0' && rawEnabled !== '1') {
    throw new Error('BIG_SALE_ENABLED must be 0 or 1');
  }
  const assetId = (env.BIG_SALE_ASSET_ID ?? 'big-sale').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(assetId)) {
    throw new Error('BIG_SALE_ASSET_ID must be a short identifier (letters, digits, _ or -)');
  }
  const priceRawPerBig = cny6Env(env, 'BIG_SALE_PRICE_CNY', DEFAULT_PRICE_CNY);
  const minAmountRaw = cny6Env(env, 'BIG_SALE_MIN_CNY', DEFAULT_MIN_CNY);
  const maxAmountRaw = cny6Env(env, 'BIG_SALE_MAX_CNY', DEFAULT_MAX_CNY);
  if (minAmountRaw % 10_000n !== 0n || maxAmountRaw % 10_000n !== 0n) {
    throw new Error('BIG_SALE_MIN_CNY / BIG_SALE_MAX_CNY must have at most 2 decimal places (fen)');
  }
  if (minAmountRaw > maxAmountRaw) {
    throw new Error('BIG_SALE_MIN_CNY must not exceed BIG_SALE_MAX_CNY');
  }
  const feeBps = feeBpsEnv(env, 'BIG_SALE_FEE_BPS', DEFAULT_FEE_BPS);
  const feeFixedRaw = nonNegativeCny6Env(env, 'BIG_SALE_FEE_FIXED_CNY', DEFAULT_FEE_FIXED_CNY);
  if (feeFixedRaw % 10_000n !== 0n) {
    throw new Error('BIG_SALE_FEE_FIXED_CNY must have at most 2 decimal places (fen)');
  }
  return {
    enabled: rawEnabled === '1',
    assetId,
    priceRawPerBig,
    minAmountRaw,
    maxAmountRaw,
    feeBps,
    feeFixedRaw,
    returnUrl: (env.BIG_SALE_RETURN_URL ?? DEFAULT_RETURN_URL).trim() || DEFAULT_RETURN_URL,
    cancelUrl: (env.BIG_SALE_CANCEL_URL ?? DEFAULT_CANCEL_URL).trim() || DEFAULT_CANCEL_URL,
  };
}

/**
 * Synthetic execution asset for BIG-sale operations. `assets` table has an FK
 * from `operations.asset_id`, and `BigtAiL1Minter` needs an asset with
 * `l1TokenId: 'bc'`; keeping this internal id out of `/assets` means the sale
 * does not appear as a new deposit/issuance asset to the wallet.
 */
export function withBigSaleAsset(assets: AssetConfig[], config: BigSaleConfig): AssetConfig[] {
  if (assets.some((asset) => asset.assetId === config.assetId)) {
    throw new Error(
      `BIG_SALE_ASSET_ID '${config.assetId}' collides with a configured asset; choose an internal id`,
    );
  }
  const saleAsset: AssetConfig = {
    assetId: config.assetId,
    symbol: 'BIG',
    depositKind: 'l1',
    l1TokenId: 'bc',
    externalDecimals: 6,
    l1Decimals: 6,
    maxSupplyRaw: 0n,
    maxMintRaw: 0n,
    enabled: true,
  };
  return [...assets, saleAsset];
}

export interface BigSaleQuote {
  amountRaw: bigint;
  bigAmountRaw: bigint;
  priceRawPerBig: bigint;
}

/** Quote a CNY amount in fen. Any BIG remainder below 6 decimals is floored. */
export function quoteBigSale(amount: string, config: BigSaleConfig): BigSaleQuote {
  const amountRaw = parseCny6(amount);
  if (amountRaw % 10_000n !== 0n) {
    throw new Error('CNY amount must have at most 2 decimal places');
  }
  if (amountRaw < config.minAmountRaw || amountRaw > config.maxAmountRaw) {
    throw new Error(
      `amount must be between ${formatCny6(config.minAmountRaw)} and ${formatCny6(config.maxAmountRaw)} CNY`,
    );
  }
  const bigAmountRaw = (amountRaw * 1_000_000n) / config.priceRawPerBig;
  if (bigAmountRaw <= 0n) throw new Error('amount buys no BIG at the configured price');
  return { amountRaw, bigAmountRaw, priceRawPerBig: config.priceRawPerBig };
}

/** Fields shared by the service and its websocket-free payment hook. */
export interface BigSaleWebhookResult {
  duplicate?: boolean;
  ignored?: boolean;
  credited?: boolean;
  operationId?: string;
}

export interface BigSaleServiceOptions {
  store: Store;
  config: BigSaleConfig;
  gateway?: PaymentGateway;
  /** False when Stripe or the L1 payout signer is not configured. */
  ready: boolean;
  /** User-safe explanation when not ready (never contains secrets). */
  reason?: string;
  now?: () => string;
  newId?: () => string;
  newOperationId?: () => string;
}

function saleStatusFromProvider(status: string): BigSaleRecord['status'] {
  switch (status) {
    case 'requires_action': return 'requires_action';
    case 'processing': return 'processing';
    case 'refunded': return 'refunded';
    case 'disputed': return 'disputed';
    case 'failed': return 'failed';
    case 'succeeded': return 'paid';
    default: return 'processing';
  }
}

export class BigSaleService {
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly newOperationId: () => string;

  constructor(private readonly options: BigSaleServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => `bigbuy_${Math.random().toString(36).slice(2, 12)}`);
    this.newOperationId = options.newOperationId
      ?? (() => `op_${Math.random().toString(36).slice(2, 12)}`);
  }

  configView(): BigSaleConfigView {
    const config = this.options.config;
    const ready = this.options.ready && config.enabled;
    const reason = ready ? undefined : (this.options.reason ?? (config.enabled ? 'not configured' : 'disabled'));
    return {
      enabled: config.enabled,
      ready,
      symbol: 'BIG',
      assetId: config.assetId,
      l1TokenId: 'bc',
      decimals: 6,
      provider: 'stripe',
      method: 'wechat_pay',
      currency: 'CNY',
      priceRawPerBig: config.priceRawPerBig.toString(),
      priceCnyPerBig: formatCny6(config.priceRawPerBig),
      minAmountRaw: config.minAmountRaw.toString(),
      maxAmountRaw: config.maxAmountRaw.toString(),
      minAmount: formatCny6(config.minAmountRaw),
      maxAmount: formatCny6(config.maxAmountRaw),
      feeBps: config.feeBps,
      feeFixedRaw: config.feeFixedRaw.toString(),
      ...(reason ? { reason } : {}),
    };
  }

  private buildView(record: BigSaleRecord, operation?: Operation): BigSaleView {
    const config = this.options.config;
    let status: BigSaleViewStatus = record.status;
    if (record.status === 'paid') {
      status = operation?.status === 'completed'
        ? 'completed'
        : operation?.status === 'failed' || operation?.status === 'refunded'
          ? 'failed'
          : 'paid';
    }
    const error = record.error
      ?? (operation?.status === 'failed' ? operation.error : undefined);
    return {
      orderId: record.id,
      account: record.account,
      assetId: config.assetId,
      symbol: 'BIG',
      l1TokenId: 'bc',
      decimals: 6,
      provider: record.provider,
      method: record.method,
      currency: record.currency,
      amountRaw: record.amountRaw,
      amount: formatCny6(BigInt(record.amountRaw)),
      feeRaw: record.feeRaw ?? '0',
      fee: formatCny6(BigInt(record.feeRaw ?? '0')),
      chargeRaw: record.chargeRaw ?? record.amountRaw,
      charge: formatCny6(BigInt(record.chargeRaw ?? record.amountRaw)),
      bigAmountRaw: record.bigAmountRaw,
      bigAmount: formatAmount(record.bigAmountRaw, 6),
      priceRawPerBig: record.priceRawPerBig,
      priceCnyPerBig: formatCny6(BigInt(record.priceRawPerBig)),
      status,
      ...(record.checkoutUrl ? { checkoutUrl: record.checkoutUrl } : {}),
      ...(record.operationId ? { operationId: record.operationId } : {}),
      ...(operation?.payoutRef ? { payoutTxHash: operation.payoutRef } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(error ? { error } : {}),
    };
  }

  private async viewFor(record: BigSaleRecord): Promise<BigSaleView> {
    const operation = record.operationId
      ? await this.options.store.getOperation(record.operationId)
      : undefined;
    return this.buildView(record, operation);
  }

  async createOrder(input: {
    account: string;
    amount: string;
    idempotencyKey?: string;
  }): Promise<BigSaleView> {
    const config = this.options.config;
    if (!config.enabled) throw new PaymentError(503, 'direct BIG purchase is disabled');
    if (!this.options.ready || !this.options.gateway) {
      throw new PaymentError(503, this.options.reason ?? 'direct BIG purchase is not configured');
    }
    const account = input.account.trim();
    if (!account) throw new PaymentError(400, 'account is required');
    let quote: BigSaleQuote;
    try {
      quote = quoteBigSale(input.amount, config);
    } catch (error) {
      throw new PaymentError(400, error instanceof Error ? error.message : String(error));
    }
    const providerFeeRaw = grossUpChargeRaw(
      quote.amountRaw,
      config.feeBps,
      config.feeFixedRaw,
    ) - quote.amountRaw;
    const chargeRaw = quote.amountRaw + providerFeeRaw;
    const now = this.now();
    const record: BigSaleRecord = {
      id: this.newId(),
      account,
      provider: 'stripe',
      method: 'wechat_pay',
      currency: 'CNY',
      amountRaw: quote.amountRaw.toString(),
      feeRaw: providerFeeRaw.toString(),
      chargeRaw: chargeRaw.toString(),
      bigAmountRaw: quote.bigAmountRaw.toString(),
      priceRawPerBig: quote.priceRawPerBig.toString(),
      status: 'created',
      ...(input.idempotencyKey?.trim() ? { idempotencyKey: input.idempotencyKey.trim() } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.options.store.createBigSale(record);
    if (!created.created) return this.viewFor(created.record);
    try {
      const intent = await this.options.gateway.createIntent({
        intentId: record.id,
        account,
        assetId: config.assetId,
        amountRaw: quote.amountRaw,
        chargeRaw,
        feeRaw: providerFeeRaw,
        netRaw: quote.amountRaw,
        currency: 'CNY',
        method: 'wechat_pay',
        returnUrl: config.returnUrl,
        cancelUrl: config.cancelUrl,
        productName: `Buy BIG (${formatAmount(quote.bigAmountRaw.toString(), 6)} BIG)`,
      });
      const updated: BigSaleRecord = {
        ...record,
        status: intent.status,
        providerIntentId: intent.providerIntentId,
        checkoutUrl: intent.checkoutUrl,
        updatedAt: this.now(),
      };
      await this.options.store.saveBigSale(updated);
      return this.viewFor(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.options.store.saveBigSale({
        ...record,
        status: 'failed',
        error: message,
        updatedAt: this.now(),
      });
      throw new PaymentError(502, `could not start stripe checkout: ${message}`);
    }
  }

  async getOrder(id: string, account?: string): Promise<BigSaleView> {
    const record = await this.options.store.getBigSale(id);
    if (!record || (account && record.account !== account)) {
      throw new PaymentError(404, 'big purchase not found');
    }
    return this.viewFor(record);
  }

  async listOrders(account: string, limit: number): Promise<BigSaleView[]> {
    const rows = await this.options.store.listBigSales(account, limit);
    const views: BigSaleView[] = [];
    for (const row of rows) views.push(await this.viewFor(row));
    return views;
  }

  /**
   * Provider webhook entry called when the event is not a USD `payment_intents`
   * record. The caller has already verified the signature, recorded the event
   * and re-read the provider; this method only verifies the capture and writes
   * the sale/operation atomically.
   */
  async handleWebhookEvent(event: ProviderEvent): Promise<BigSaleWebhookResult> {
    let sale: BigSaleRecord | undefined;
    if (event.intentId) sale = await this.options.store.getBigSale(event.intentId);
    if (!sale && event.providerIntentId) {
      sale = await this.options.store.findBigSaleByProvider(event.provider, event.providerIntentId);
    }
    if (!sale) return { ignored: true };
    const riskEvent = /refund|dispute|denied|cancel/i.test(event.type);
    if (sale.status === 'paid' && sale.operationId && !riskEvent) {
      return { duplicate: true, operationId: sale.operationId };
    }
    const providerIntentId = sale.providerIntentId ?? event.providerIntentId;
    if (!providerIntentId) return { ignored: true };
    const gateway = this.options.gateway;
    if (!gateway) throw new PaymentError(503, 'payment provider is not configured', true);

    try {
      const state = await gateway.getIntent(providerIntentId);
      const terminalRisk = state.status === 'refunded' || state.status === 'disputed';
      if (state.status !== 'succeeded') {
        if (terminalRisk) {
          await this.options.store.saveBigSale({
            ...sale,
            status: state.status === 'refunded' ? 'refunded' : 'disputed',
            providerChargeId: state.chargeId ?? sale.providerChargeId,
            updatedAt: this.now(),
          });
          return { ignored: true };
        }
        // A late stale event must not move an already-paid sale back to
        // processing/action-required: the capture already happened.
        if (sale.operationId || sale.status === 'paid' || sale.status === 'refunded'
          || sale.status === 'disputed' || sale.status === 'failed' || sale.status === 'expired') {
          return { ignored: true };
        }
        await this.options.store.saveBigSale({
          ...sale,
          status: saleStatusFromProvider(state.status),
          providerChargeId: state.chargeId ?? sale.providerChargeId,
          updatedAt: this.now(),
        });
        return { ignored: true };
      }

      const verdict = await gateway.verifyCapture(providerIntentId, {
        intentId: sale.id,
        account: sale.account,
        amountRaw: BigInt(sale.chargeRaw ?? sale.amountRaw),
        currency: 'CNY',
      });
      if (!verdict.ok) {
        if (verdict.retryable) {
          throw new PaymentError(503, `payment not final: ${verdict.reason}`, true);
        }
        await this.options.store.saveBigSale({
          ...sale,
          status: 'disputed',
          error: verdict.reason,
          updatedAt: this.now(),
        });
        return { ignored: true };
      }
      if (sale.operationId) return { duplicate: true, operationId: sale.operationId };
      if (sale.status === 'refunded' || sale.status === 'disputed') return { ignored: true };
      return this.creditSale(sale, verdict.chargeId);
    } catch (error) {
      if (error instanceof PaymentError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new PaymentError(503, `provider state could not be verified: ${message}`, true);
    }
  }

  /** Operator recovery for a captured payment whose webhook was missed. */
  async settleOrder(id: string): Promise<{ status: 'credited' | 'duplicate'; operationId?: string }> {
    const sale = await this.options.store.getBigSale(id);
    if (!sale) throw new PaymentError(404, 'big purchase not found');
    if (sale.operationId) {
      return { status: 'duplicate', operationId: sale.operationId };
    }
    if (sale.status === 'failed' || sale.status === 'expired'
      || sale.status === 'refunded' || sale.status === 'disputed') {
      throw new PaymentError(409, `purchase is ${sale.status}`);
    }
    const gateway = this.options.gateway;
    if (!gateway || !sale.providerIntentId) {
      throw new PaymentError(503, 'payment provider is not configured');
    }
    const state = await gateway.getIntent(sale.providerIntentId);
    if (state.status !== 'succeeded') {
      throw new PaymentError(409, `payment is ${state.status} at the provider`);
    }
    const verdict = await gateway.verifyCapture(sale.providerIntentId, {
      intentId: sale.id,
      account: sale.account,
      amountRaw: BigInt(sale.chargeRaw ?? sale.amountRaw),
      currency: 'CNY',
    });
    if (!verdict.ok) throw new PaymentError(409, verdict.reason, verdict.retryable === true);
    const credited = await this.creditSale(sale, verdict.chargeId);
    return credited.credited
      ? { status: 'credited', ...(credited.operationId ? { operationId: credited.operationId } : {}) }
      : { status: 'duplicate', ...(credited.operationId ? { operationId: credited.operationId } : {}) };
  }

  private async creditSale(
    sale: BigSaleRecord,
    chargeId: string,
  ): Promise<BigSaleWebhookResult> {
    const now = this.now();
    const op: Operation = {
      id: this.newOperationId(),
      kind: 'big_buy',
      assetId: this.options.config.assetId,
      account: sale.account,
      amountRaw: sale.amountRaw,
      l1AmountRaw: sale.bigAmountRaw,
      status: 'pending',
      externalRef: sale.id,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    const result = await this.options.store.completeBigSale(
      {
        ...sale,
        status: 'paid',
        providerChargeId: chargeId,
        updatedAt: now,
      },
      op,
    );
    if (result === 'credited') return { credited: true, operationId: op.id };
    const current = await this.options.store.getBigSale(sale.id);
    return {
      credited: false,
      duplicate: true,
      ...(current?.operationId ? { operationId: current.operationId } : {}),
    };
  }
}

/** Re-exported for callers that only need the type from this module. */
export type { BigSaleConfigView, BigSaleRecord, BigSaleView };
