import { describe, expect, it } from 'vitest';
import {
  bigBuyAmountError,
  bigBuyChargeRaw,
  bigBuyFeeRaw,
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
  feeBps: 500,
  feeFixedRaw: '2000000',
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
  feeRaw: '7370000',
  chargeRaw: '107370000',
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
      feeBps: 500,
      feeFixedRaw: 2_000_000n,
    });
    // An older issuer without fee fields is treated as no surcharge.
    const { feeBps: _bps, feeFixedRaw: _fixed, ...noFee } = CONFIG_RAW;
    expect(normalizeBigBuyConfig(noFee)).toMatchObject({ feeBps: 0, feeFixedRaw: 0n });
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, feeBps: 10_000 })).toBeNull();
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, feeBps: -1 })).toBeNull();
    expect(normalizeBigBuyConfig({ ...CONFIG_RAW, feeFixedRaw: '1.5' })).toBeNull();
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
      feeRaw: 7_370_000n,
      chargeRaw: 107_370_000n,
      bigAmountRaw: 10_000_000_000n,
      checkoutUrl: 'https://checkout.stripe.test/cs_1',
    });
    // Legacy order without fee fields falls back to charging the price only.
    const { feeRaw: _fee, chargeRaw: _charge, ...legacyOrder } = ORDER_RAW;
    expect(normalizeBigBuyOrder(legacyOrder)).toMatchObject({
      feeRaw: 0n,
      chargeRaw: 100_000_000n,
    });
    expect(normalizeBigBuyOrder({ ...ORDER_RAW, feeRaw: 'x' })).toBeNull();
    expect(normalizeBigBuyOrder({ ...ORDER_RAW, chargeRaw: '-1' })).toBeNull();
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

  it('grosses the Stripe fee up on top of the CNY price', () => {
    const config = normalizeBigBuyConfig(CONFIG_RAW)!;
    // (100 + 2) / 0.95 = 107.3684 CNY -> 107.37
    expect(bigBuyChargeRaw(100_000_000n, config)).toBe(107_370_000n);
    expect(bigBuyFeeRaw(100_000_000n, config)).toBe(7_370_000n);
    const noFee = normalizeBigBuyConfig({
      ...CONFIG_RAW, feeBps: 0, feeFixedRaw: '0',
    })!;
    expect(bigBuyChargeRaw(100_000_000n, noFee)).toBe(100_000_000n);
    expect(bigBuyFeeRaw(100_000_000n, noFee)).toBe(0n);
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
