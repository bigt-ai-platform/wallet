import { describe, expect, it } from 'vitest';
import {
  AmountError, centsToRaw, feeFromBps, formatUsd6, grossUpChargeRaw, parseProviderDecimal,
  parseUsd6, providerFeeRaw, rawToCents,
} from '../src/payments/amount.js';

describe('payment amount conversion', () => {
  it('parses USD decimals into 6-decimal raw', () => {
    expect(parseUsd6('100.00')).toBe(100_000_000n);
    expect(parseUsd6('1.5')).toBe(1_500_000n);
    expect(parseUsd6('0.000001')).toBe(1n);
    expect(parseUsd6('1,000.25')).toBe(1_000_250_000n);
  });

  it('rejects invalid, zero and sub-micro amounts', () => {
    expect(() => parseUsd6('0')).toThrow(AmountError);
    expect(() => parseUsd6('-1')).toThrow(AmountError);
    expect(() => parseUsd6('1.0000001')).toThrow(AmountError);
    expect(() => parseUsd6('abc')).toThrow(AmountError);
    // A comma-decimal locale must not become a 100x amount.
    expect(() => parseUsd6('1,5')).toThrow(AmountError);
    expect(() => parseUsd6('1,00')).toThrow(AmountError);
    expect(() => parseUsd6('1,000,')).toThrow(AmountError);
    expect(() => parseUsd6('1,0000.25')).toThrow(AmountError);
  });

  it('round-trips Stripe cents and refuses sub-cent amounts', () => {
    expect(centsToRaw(10_000n)).toBe(100_000_000n);
    expect(rawToCents(100_000_000n)).toBe(10_000n);
    expect(() => rawToCents(1n)).toThrow(AmountError);
  });

  it('parses provider decimal strings and formats raw', () => {
    expect(parseProviderDecimal('100.00')).toBe(100_000_000n);
    expect(formatUsd6(100_000_000n)).toBe('100');
    expect(formatUsd6(100_500_000n)).toBe('100.5');
    expect(formatUsd6(1n)).toBe('0.000001');
  });

  it('applies basis-point fees without floats', () => {
    expect(feeFromBps(100_000_000n, 290)).toBe(2_900_000n);
    expect(feeFromBps(1n, 290)).toBe(0n);
    expect(() => feeFromBps(1n, -1)).toThrow(AmountError);
  });

  it('grosses the provider fee up on top and rounds to the next cent', () => {
    expect(grossUpChargeRaw(100_000_000n, 0, 0n)).toBe(100_000_000n);
    // $100 credit, 3.5% + $0.30: ($100 + $0.30) / 0.965 = $103.9378 -> $103.94
    expect(grossUpChargeRaw(100_000_000n, 350, 300_000n)).toBe(103_940_000n);
    expect(providerFeeRaw(100_000_000n, 350, 300_000n)).toBe(3_940_000n);
    // CNY 100 credit, 5% + CNY 2.00: (100 + 2) / 0.95 = 107.3684 -> 107.37
    expect(grossUpChargeRaw(100_000_000n, 500, 2_000_000n)).toBe(107_370_000n);
    expect(providerFeeRaw(100_000_000n, 500, 2_000_000n)).toBe(7_370_000n);
    expect(() => grossUpChargeRaw(1n, 350, 0n)).toThrow(AmountError);
    expect(() => grossUpChargeRaw(100_000_000n, 10_000, 0n)).toThrow(AmountError);
    expect(() => grossUpChargeRaw(100_000_000n, 350, 1n)).toThrow(AmountError);
  });
});
