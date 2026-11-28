/**
 * Redemption readiness, re-checked immediately before a **new** L1 funding
 * payment.
 *
 * The deposit page loads `/assets` when it opens, but the issuer can pause
 * redemption (withdrawing `redemptionAddress`) or reissue the token (new
 * `l1TokenId`) while the page sits open. Funding after that strands the
 * return: the payment is real, and the intent is refused. So a fresh payment
 * re-reads the issuer and refuses when it no longer matches what the user saw.
 *
 * Resuming an **already sent** funding tx is deliberately not re-checked: the
 * tokens are gone, and only the intent can recover them.
 */

export type RedeemReadinessReason = 'no-address' | 'token-changed' | 'address-changed';

export interface RedeemReadiness {
  ok: boolean;
  reason?: RedeemReadinessReason;
}

export function checkRedeemReadiness(input: {
  /** Token id the page (and the wallet's balance) is bound to. */
  expectedTokenId: string;
  /** Address the user approved; re-checked after the approval sheet closes. */
  expectedAddress?: string;
  /** The issuer's answer fetched right now; undefined when it was unreachable. */
  fresh: { l1TokenId?: string; redemptionAddress?: string } | undefined;
}): RedeemReadiness {
  // A withdrawn address means release is paused: do not fund.
  if (!input.fresh?.redemptionAddress) return { ok: false, reason: 'no-address' };
  // A reissued token would be a different asset than the one being returned.
  if (!input.fresh.l1TokenId || input.fresh.l1TokenId !== input.expectedTokenId) {
    return { ok: false, reason: 'token-changed' };
  }
  // Rotating the address while the approval sheet is open would send the return
  // somewhere the user never reviewed.
  if (input.expectedAddress && input.fresh.redemptionAddress !== input.expectedAddress) {
    return { ok: false, reason: 'address-changed' };
  }
  return { ok: true };
}
