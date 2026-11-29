import { describe, expect, it } from 'vitest';
import { bumpFee, replacementFees } from '../fees';

describe('EIP-1559 replacement fees', () => {
  it('bumps by at least 12.5% and rounds up', () => {
    expect(bumpFee(100n)).toBe(113n); // 112.5 ceil
    expect(bumpFee(8n)).toBe(9n);
    expect(bumpFee(0n)).toBe(1n);
    expect(bumpFee(1_000_000_000n)).toBe(1_125_000_000n);
  });

  it('never drops below the current network estimate', () => {
    const fees = replacementFees(
      { maxFeePerGas: 100n, maxPriorityFeePerGas: 10n },
      { maxFeePerGas: 500n, maxPriorityFeePerGas: 2n }
    );
    expect(fees.maxPriorityFeePerGas).toBe(12n); // 10 * 1.125 ceil
    expect(fees.maxFeePerGas).toBe(500n);
  });

  it('keeps maxFee >= maxPriority at high tips', () => {
    const fees = replacementFees(
      { maxFeePerGas: 100n, maxPriorityFeePerGas: 90n },
      { maxFeePerGas: 100n, maxPriorityFeePerGas: 95n }
    );
    // 90 * 1.125 = 101.25 -> 102; maxFee is bumped to 113 but at least the tip.
    expect(fees.maxPriorityFeePerGas).toBe(102n);
    expect(fees.maxFeePerGas).toBeGreaterThanOrEqual(fees.maxPriorityFeePerGas);
  });
});
