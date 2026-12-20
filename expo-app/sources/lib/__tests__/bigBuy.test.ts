import { describe, expect, it } from 'vitest';
import {
  bigBuyAmountError,
  canReopenBigBuyCheckout,
  isPendingBigBuy,
  normalizeBigBuyConfig,
  normalizeBigBuyOrder,
  parseBigBuyCny,
  quoteBigBuyBigRaw,
} from '../bigBuy';

const CONFIG_RAW = {
  enabled: true,
  ready: true,
  symbol: 'BIG',
  assetId: 'big-sale',
  l1TokenId: 'bc',
  decimals: 6,
  provider: 'stripe',
  method: 'wechat_pay',
  currency: 'CNY',
  priceRawPerBig: '10000',
  minAmountRaw: '1000000',
  maxAmountRaw: '10000000000',
};

const ORDER_RAW = {
  orderId: 'bigbuy_1',
  account: '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3',
  assetId: 'big-sale',
  symbol: 'BIG',
  l1TokenId: 'bc',
  decimals: 6,
  provider: 'stripe',
  method: 'wechat_pay',
  currency: 'CNY',
  amountRaw: '100000000',
  bigAmountRaw: '10000000000',
  priceRawPerBig: '10000',
  status: 'requires_action',
  checkoutUrl: 'https://checkout.stripe.test/cs_1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('direct BIG purchase helpers', () => {
  it('normalizes a valid issuer configuration and refuses another token or rail', () => {
    const parsed = normalizeBigBuyConfig(CONFIG_RAW);
    expect(parsed).toMatchObject({
      enabled: true,
      ready: true,
      assetId: 'big-sale',
      priceRawPerBig: 10_000n,
      minRaw: 1_000_000n,
      maxRaw: 10_000_000_000n,
    });
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, symbol: 'USDT' })).toBeNull();
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, l1TokenId: 'usdt' })).toBeNull();
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, method: 'card' })).toBeNull();
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, currency: 'USD' })).toBeNull();
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, priceRawPerBig: '0' })).toBeNull();
    expect(normalizeBigBuyConfig({
      ...CONFIG_RAW, minAmountRaw: '2000000', maxAmountRaw: '1000000',
    })).toBeNull();
    // A ready flag without enabled must not advertise a purchase.
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, enabled: false })?.ready).toBe(false);
  });

  it('normalizes an order and rejects malformed or non-BIG rows', () => {
    const order = normalizeBigBuyOrder(ORDER_RAW);
    expect(order).toMatchObject({
      orderId: 'bigbuy_1',
      status: 'requires_action',
      amountRaw: 100_000_000n,
      bigAmountRaw: 10_000_000_000n,
      checkoutUrl: 'https://checkout.stripe.test/cs_1',
    });
    expect(normalizeBigBuyOrder({ ...ORDER_RAW, status: 'unknown' })).toBeNull();
    expect(normalizeBigBuyOrder({ ...ORDER_RAW, checkoutUrl: 'javascript:alert(1)' })).toBeNull();
    expect(normalizeBigBuyOrder({ ...ORDER_RAW, currency: 'USD' })).toBeNull();
    expect(normalizeBigBuyOrder({ ...ORDER_RAW, amountRaw: '0' })).toBeNull();
  });

  it('parses CNY with at most two decimals and quotes whole BIG', () => {
    expect(parseBigBuyCny('100')).toBe(100_000_000n);
    expect(parseBigBuyCny('1.5')).toBe(1_500_000n);
    expect(parseBigBuyCny('0.01')).toBe(10_000n);
    expect(parseBigBuyCny('1,5')).toBeNull();
    expect(parseBigBuyCny('1.234')).toBeNull();
    expect(parseBigBuyCny('')).toBeNull();
    expect(parseBigBuyCny('0')).toBeNull();
    // 100 CNY at 0.01 CNY/BIG = 10,000 BIG (6-decimal raw).
    expect(quoteBigBuyBigRaw(100_000_000n, 10_000n)).toBe(10_000_000_000n);
    expect(quoteBigBuyBigRaw(0n, 10_000n)).toBeNull();
    expect(quoteBigBuyBigRaw(100n, 0n)).toBeNull();
  });

  it('validates limits and tells pending from terminal or reopenable states', () => {
    const config = normalizeBigBuyConfig(CONFIG_RAW)!;
    expect(bigBuyAmountError(null, config)).toBe('invalid');
    expect(bigBuyAmountError(0n, config)).toBe('empty');
    expect(bigBuyAmountError(999_999n, config)).toBe('too-small');
    expect(bigBuyAmountError(10_000_000_001n, config)).toBe('too-large');
    expect(bigBuyAmountError(1_000_000n, config)).toBeNull();
    expect(isPendingBigBuy('requires_action')).toBe(true);
    expect(isPendingBigBuy('paid')).toBe(true);
    expect(isPendingBigBuy('completed')).toBe(false);
    expect(isPendingBigBuy('failed')).toBe(false);
    expect(canReopenBigBuyCheckout('requires_action')).toBe(true);
    expect(canReopenBigBuyCheckout('paid')).toBe(false);
  });
});
