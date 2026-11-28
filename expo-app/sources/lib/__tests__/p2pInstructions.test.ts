import { describe, it, expect } from 'vitest';
import {
  instructionsVisibility,
  localInstructionsDeadline,
  toCachedInstructions,
} from '../p2pInstructions';

const PAY_BY = 1_700_000_900; // engine unix seconds
const SERVER_MS = 1_700_000_890_000; // engine ms, 10s before payBy
const REQ_WALL = 1_700_000_000_000; // device wall clock at request (skewed)
const REQ_MONO = 5_000; // device monotonic at request

function deadline(overrides: Record<string, unknown> = {}) {
  return localInstructionsDeadline({
    payBy: PAY_BY,
    serverNowMs: SERVER_MS,
    requestedAtWall: REQ_WALL,
    requestedAtMono: REQ_MONO,
    ...overrides,
  })!;
}

describe('localInstructionsDeadline', () => {
  it('translates the engine deadline with elapsed time only', () => {
    expect(deadline()).toEqual({
      monoMs: REQ_MONO + 10_000,
      wallMs: REQ_WALL + 10_000,
    });
  });

  it('treats a seconds-only engine clock at the top of its second', () => {
    // serverNow 1_700_000_890 is a floor: the real time could be 890.999.
    expect(
      deadline({ serverNowMs: undefined, serverNow: Math.floor(SERVER_MS / 1000) }),
    ).toEqual({
      monoMs: REQ_MONO + 9_000, // 1s conservative
      wallMs: REQ_WALL + 9_000,
    });
  });

  it('has no deadline without a usable engine clock', () => {
    for (const serverNow of [undefined, 0, -1, 1.5, Number.NaN]) {
      expect(
        localInstructionsDeadline({
          payBy: PAY_BY,
          serverNow,
          requestedAtWall: REQ_WALL,
          requestedAtMono: REQ_MONO,
        }),
      ).toBeUndefined();
    }
  });

  it('has no deadline for a malformed payBy', () => {
    for (const payBy of [undefined, 0, -1, 1.5, Number.NaN]) {
      expect(
        localInstructionsDeadline({
          payBy,
          serverNowMs: SERVER_MS,
          requestedAtWall: REQ_WALL,
          requestedAtMono: REQ_MONO,
        }),
      ).toBeUndefined();
    }
  });

  it('refuses a deadline whose milliseconds are not exactly representable', () => {
    // A huge remote value must not create an effectively unbounded window.
    expect(
      localInstructionsDeadline({
        payBy: Number.MAX_SAFE_INTEGER,
        serverNowMs: SERVER_MS,
        requestedAtWall: REQ_WALL,
        requestedAtMono: REQ_MONO,
      }),
    ).toBeUndefined();
  });
});

describe('payment-instructions visibility', () => {
  it('stays payable before the deadline', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO + 9_999,
        nowWall: REQ_WALL + 9_999,
      }),
    ).toBe('payable');
  });

  it('flips to expired exactly at the deadline', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO + 10_000,
        nowWall: REQ_WALL + 9_000,
      }),
    ).toBe('expired');
  });

  it('expires on the monotonic clock when the wall clock is moved back', () => {
    // The phone clock jumps two minutes backwards after the fetch; the
    // monotonic anchor still closes the window on time.
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO + 10_000,
        nowWall: REQ_WALL - 120_000,
      }),
    ).toBe('expired');
  });

  it('expires on the wall clock across deep sleep (monotonic stalled)', () => {
    // A suspended device can freeze the monotonic clock; wall time still ran.
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO + 1_000,
        nowWall: REQ_WALL + 60_000,
      }),
    ).toBe('expired');
  });

  it('is expired for a response that arrives after the deadline', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO + 10_001,
        nowWall: REQ_WALL + 10_001,
      }),
    ).toBe('expired');
  });

  it('keeps the details once the buyer has claimed (already paid)', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_CLAIMED',
        frozen: false,
        nowMono: REQ_MONO + 600_000,
        nowWall: REQ_WALL + 600_000,
      }),
    ).toBe('payable');
  });

  it('pauses for a dispute or refund arbitration regardless of the deadline', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_PENDING',
        frozen: true,
        nowMono: REQ_MONO,
        nowWall: REQ_WALL,
      }),
    ).toBe('paused');
    expect(
      instructionsVisibility({
        deadline: deadline(),
        status: 'PAYMENT_CLAIMED',
        frozen: true,
        nowMono: REQ_MONO + 600_000,
        nowWall: REQ_WALL + 600_000,
      }),
    ).toBe('paused');
  });

  it('refuses to present a pending destination without a trustworthy deadline', () => {
    expect(
      instructionsVisibility({
        deadline: undefined,
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO,
        nowWall: REQ_WALL,
      }),
    ).toBe('invalid');
    expect(
      instructionsVisibility({
        deadline: { monoMs: Number.NaN, wallMs: REQ_WALL + 1 },
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO,
        nowWall: REQ_WALL,
      }),
    ).toBe('invalid');
  });

  it('keeps a claimed record even with a malformed deadline', () => {
    expect(
      instructionsVisibility({
        deadline: undefined,
        status: 'PAYMENT_CLAIMED',
        frozen: false,
        nowMono: REQ_MONO,
        nowWall: REQ_WALL,
      }),
    ).toBe('payable');
  });

  it('is invalid for a copy cached before a suspension, even before the deadline', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        stale: true,
        status: 'PAYMENT_PENDING',
        frozen: false,
        nowMono: REQ_MONO,
        nowWall: REQ_WALL,
      }),
    ).toBe('invalid');
  });

  it('keeps a claimed record after a suspension (details only)', () => {
    expect(
      instructionsVisibility({
        deadline: deadline(),
        stale: true,
        status: 'PAYMENT_CLAIMED',
        frozen: false,
        nowMono: REQ_MONO + 600_000,
        nowWall: REQ_WALL + 600_000,
      }),
    ).toBe('payable');
  });
});

describe('toCachedInstructions', () => {
  const response = {
    method: 'wechat' as const,
    rail: 'wechat',
    accountName: 'Zhang San',
    account: 'wxid_1',
    amount: '715',
    currency: 'CNY',
    remark: 'a1b2c3d4e5f6',
    payBy: PAY_BY,
    serverNow: 1,
    serverNowMs: 2,
  };

  it('always overwrites the deadline, ignoring one injected by the response', () => {
    // The endpoint is remote JSON: a `deadline` field in the body must never be
    // trusted just because the engine clock was unusable.
    const injected = { ...response, deadline: { monoMs: 9e15, wallMs: 9e15 } };
    const cached = toCachedInstructions(injected, undefined);
    expect(cached.deadline).toBeUndefined();
    expect(cached.stale).toBe(false);
  });

  it('copies only the known fields', () => {
    const cached = toCachedInstructions(
      { ...response, unexpected: 'x' } as typeof response,
      { monoMs: 1, wallMs: 2 },
    );
    expect(cached).not.toHaveProperty('unexpected');
    expect(cached.deadline).toEqual({ monoMs: 1, wallMs: 2 });
    expect(cached.account).toBe('wxid_1');
  });
});
