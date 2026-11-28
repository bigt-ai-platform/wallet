/**
 * Whether the cached payment-instructions panel may still invite a payment
 * (docs/p2p.md §9/§12).
 *
 * The engine refuses to re-serve a destination past `payBy` and refuses every
 * action on a frozen swap, so the copy already on the buyer's screen must obey
 * the same rules — a stale QR is an invitation to pay into a trade the sweep
 * may refund, or one that is under dispute.
 *
 * `expired`/`invalid` apply only while the swap is still awaiting payment: a
 * buyer who already claimed keeps the details for their own records. A pending
 * swap with no trustworthy deadline is never presented as payable — without a
 * cutoff the account and QR would have no enforceable window.
 */
export type InstructionsVisibility =
  | 'payable'
  | 'expired'
  | 'paused'
  | 'invalid';

/**
 * The engine deadline translated into **two** device clocks, taken together:
 *
 *  · `monoMs` — a monotonic clock (`performance.now`), immune to wall-clock
 *    changes while the app is awake;
 *  · `wallMs` — the wall clock, which still advances across deep sleep, where
 *    a monotonic clock can stall.
 *
 * The panel expires when **either** passes, so moving the phone clock back
 * cannot reopen a closed window and a suspended device cannot keep one open.
 */
export interface InstructionsDeadline {
  monoMs: number;
  wallMs: number;
}

/** Monotonic milliseconds when the platform offers them. */
export function monotonicNow(): number {
  const perf = typeof performance !== 'undefined' ? performance : undefined;
  return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
}

import type { P2pPaymentInstructions } from '@/services/p2p';

/**
 * Translate the engine's frozen `payBy` into device time using elapsed time
 * only — the device's absolute clock offset cancels out. Both anchor points are
 * the **request**, so transit can only make the panel expire early.
 *
 * Engine time must be present and plausible: a seconds-only response is rounded
 * down, so it is taken as the top of that second (`serverNow + 1`), which again
 * can only shorten the window. Without a usable engine clock the deadline is
 * `undefined` and the panel asks for a retry rather than trusting the phone.
 */
export function localInstructionsDeadline(args: {
  payBy?: number;
  serverNow?: number;
  serverNowMs?: number;
  requestedAtWall: number;
  requestedAtMono: number;
}): InstructionsDeadline | undefined {
  const { payBy, serverNow, serverNowMs, requestedAtWall, requestedAtMono } =
    args;
  if (typeof payBy !== 'number' || !Number.isSafeInteger(payBy) || payBy <= 0)
    return undefined;
  // `payBy` is seconds, but the panel works in milliseconds. Reject a value
  // whose millisecond deadline is not exactly representable, so a malformed
  // remote response cannot create an effectively unbounded window.
  const payByMs = payBy * 1000;
  if (!Number.isSafeInteger(payByMs)) return undefined;
  let serverMs: number | undefined;
  if (
    typeof serverNowMs === 'number' &&
    Number.isSafeInteger(serverNowMs) &&
    serverNowMs > 0
  ) {
    serverMs = serverNowMs;
  } else if (
    typeof serverNow === 'number' &&
    Number.isSafeInteger(serverNow) &&
    serverNow > 0
  ) {
    serverMs = (serverNow + 1) * 1000;
  }
  if (serverMs === undefined) return undefined;
  const remaining = payBy * 1000 - serverMs;
  return {
    monoMs: requestedAtMono + remaining,
    wallMs: requestedAtWall + remaining,
  };
}

export function instructionsVisibility(args: {
  /** Device-clock deadline (`localInstructionsDeadline`). */
  deadline?: InstructionsDeadline;
  /** The app was suspended since this copy was fetched: revalidate first. */
  stale?: boolean;
  status: string;
  frozen: boolean;
  nowMono: number;
  nowWall: number;
}): InstructionsVisibility {
  if (args.frozen) return 'paused';
  if (args.status === 'PAYMENT_PENDING') {
    // A copy fetched before a suspension cannot be trusted: the monotonic clock
    // may have stalled and the wall clock may have been corrected, so the
    // deadline is unknown until the engine answers again.
    if (args.stale) return 'invalid';
    const d = args.deadline;
    if (!d || !Number.isFinite(d.monoMs) || !Number.isFinite(d.wallMs))
      return 'invalid';
    if (d.monoMs <= args.nowMono || d.wallMs <= args.nowWall)
      return 'expired';
  }
  return 'payable';
}

/** Cached instructions plus the locally derived deadline and suspension flag. */
export type CachedInstructions = P2pPaymentInstructions & {
  deadline?: InstructionsDeadline;
  stale?: boolean;
};

/**
 * Build the cache entry from a response. Fields are copied explicitly and the
 * local `deadline` is always **overwritten**, so a response body can never
 * inject a deadline the client did not derive from the engine's clock.
 */
export function toCachedInstructions(
  ins: P2pPaymentInstructions,
  deadline: InstructionsDeadline | undefined,
): CachedInstructions {
  return {
    method: ins.method,
    rail: ins.rail,
    accountName: ins.accountName,
    account: ins.account,
    ...(ins.bankName !== undefined ? { bankName: ins.bankName } : {}),
    ...(ins.qr !== undefined ? { qr: ins.qr } : {}),
    amount: ins.amount,
    currency: ins.currency,
    remark: ins.remark,
    payBy: ins.payBy,
    ...(ins.serverNow !== undefined ? { serverNow: ins.serverNow } : {}),
    ...(ins.serverNowMs !== undefined ? { serverNowMs: ins.serverNowMs } : {}),
    deadline,
    stale: false,
  };
}
