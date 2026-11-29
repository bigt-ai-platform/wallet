import { describe, expect, it } from 'vitest';
import { isRevertError, revertReason } from '../errors';

describe('estimate error classification', () => {
  it('treats a real revert as "would fail"', () => {
    expect(isRevertError({ code: -32000, message: 'execution reverted: ERC20: transfer amount exceeds balance' })).toBe(true);
    expect(isRevertError({ code: 3, message: 'execution reverted' })).toBe(true);
    expect(isRevertError({ code: -32000, message: 'insufficient funds for gas * price + value' })).toBe(true);
    expect(isRevertError({ code: -32000, message: 'transfer amount exceeds balance' })).toBe(true);
    expect(isRevertError({ code: -32000, message: 'address is blacklisted' })).toBe(true);
  });

  it('treats transport and unknown errors as network trouble', () => {
    expect(isRevertError({ code: -32603, message: 'Internal JSON-RPC error' })).toBe(false);
    expect(isRevertError({ code: -32000, message: 'header not found' })).toBe(false);
    expect(isRevertError(new Error('Failed to fetch'))).toBe(false);
    expect(isRevertError(null)).toBe(false);
  });

  it('extracts a short reason from the provider message', () => {
    expect(revertReason({ message: 'execution reverted: ERC20: transfer amount exceeds balance' }))
      .toBe('ERC20: transfer amount exceeds balance');
    expect(revertReason({ message: 'Error: reverted' })).toBe('reverted');
    expect(revertReason(undefined)).toBe('');
  });
});
