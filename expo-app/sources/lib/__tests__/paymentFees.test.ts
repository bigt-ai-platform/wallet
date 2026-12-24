import { describe, expect, it } from 'vitest';
import { grossUpChargeRaw, providerFeeRaw } from '../paymentFees';

describe('payment provider fee gross-up', () => {
  it('adds the percentage and fixed fee on top, rounded up to the next cent', () => {
    expect(grossUpChargeRaw(100_000_000n, 0, 0n)).toBe(100_000_000n);
    // $100 credit, 3.5% + $0.30 -> ($100 + $0.30) / 0.965 = $103.94
    expect(grossUpChargeRaw(100_000_000n, 350, 300_000n)).toBe(103_940_000n);
    expect(providerFeeRaw(100_000_000n, 350, 300_000n)).toBe(3_940_000n);
    // CNY 100 credit, 5% + CNY 2.00 -> 107.37
    expect(grossUpChargeRaw(100_000_000n, 500, 2_000_000n)).toBe(107_370_000n);
    expect(providerFeeRaw(100_000_000n, 500, 2_000_000n)).toBe(7_370_000n);
  });

  it('rejects sub-cent amounts and invalid fee settings', () => {
    expect(() => grossUpChargeRaw(1n, 350, 0n)).toThrow();
    expect(() => grossUpChargeRaw(100_000_000n, 350, 1n)).toThrow();
    expect(() => grossUpChargeRaw(100_000_000n, 10_000, 0n)).toThrow();
    expect(() => grossUpChargeRaw(100_000_000n, -1, 0n)).toThrow();
    expect(() => grossUpChargeRaw(0n, 350, 0n)).toThrow();
    expect(() => grossUpChargeRaw(100_000_000n, 350, -1n)).toThrow();
  });
});
