import { describe, expect, it } from 'vitest';
import { checkRedeemReadiness } from '../redeemReadiness';

const CANONICAL = 'aa11'.repeat(20);
const ADDRESS = '1FB3WSJgCyhB8bGc2M1GVwA4UZbGv88wqQ';

describe('redeem readiness before funding', () => {
  it('accepts an unchanged offer', () => {
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      fresh: { l1TokenId: CANONICAL, redemptionAddress: ADDRESS },
    })).toEqual({ ok: true });
  });

  it('refuses once the issuer withdraws the redemption address', () => {
    // Release is paused: funding now would leave the return unreleasable.
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      fresh: { l1TokenId: CANONICAL },
    })).toEqual({ ok: false, reason: 'no-address' });
    // An unreachable issuer is the same answer, not a go-ahead.
    expect(checkRedeemReadiness({ expectedTokenId: CANONICAL, fresh: undefined }))
      .toEqual({ ok: false, reason: 'no-address' });
  });

  it('refuses when the canonical token was reissued under a new id', () => {
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      fresh: { l1TokenId: 'bb22'.repeat(20), redemptionAddress: ADDRESS },
    })).toEqual({ ok: false, reason: 'token-changed' });
    // A missing id is not treated as "same".
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      fresh: { redemptionAddress: ADDRESS },
    })).toEqual({ ok: false, reason: 'token-changed' });
  });

  it('refuses an address rotated while the approval sheet was open', () => {
    // The user approved ADDRESS; the issuer now publishes a different one.
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      expectedAddress: ADDRESS,
      fresh: { l1TokenId: CANONICAL, redemptionAddress: '1RotatedAddressAfterApproval' },
    })).toEqual({ ok: false, reason: 'address-changed' });
    // Unchanged after approval is fine.
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      expectedAddress: ADDRESS,
      fresh: { l1TokenId: CANONICAL, redemptionAddress: ADDRESS },
    })).toEqual({ ok: true });
    // A withdrawal after approval is the stronger failure.
    expect(checkRedeemReadiness({
      expectedTokenId: CANONICAL,
      expectedAddress: ADDRESS,
      fresh: { l1TokenId: CANONICAL },
    })).toEqual({ ok: false, reason: 'no-address' });
  });
});
