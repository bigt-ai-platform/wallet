import { describe, expect, it } from 'vitest';
import {
  bridgeActionBlocker, bridgeAmountError, bridgeDisplayAmount, bridgeStatusGate,
  checkUnwrapReadiness, checkWrapReadiness, normalizeBigBridgeAsset, wrapMemo,
} from '../bigBridge';
import type { IssuerAsset } from '@/services/ethBridge';

const TOKEN = '0x1234567890AbcdEF1234567890aBcdef12345678';
const CUSTODY = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';

const asset = (over: Partial<IssuerAsset> = {}): IssuerAsset => ({
  assetId: 'big',
  symbol: 'BIG',
  decimals: 6,
  l1TokenId: 'bc',
  bridge: {
    evmToken: TOKEN,
    l1CustodyAddress: CUSTODY,
    chainId: 1,
    minWrapRaw: '1000000',
    maxWrapRaw: '1000000000000',
    minUnwrapRaw: '2000000',
    maxUnwrapRaw: '500000000000',
    l1FeeFloatRaw: '100000000',
    paused: false,
    ready: true,
    wrapReady: true,
    unwrapReady: true,
  },
  ...over,
});

describe('BIG bridge asset', () => {
  it('normalizes a valid issuer row', () => {
    const parsed = normalizeBigBridgeAsset(asset());
    expect(parsed).toMatchObject({
      evmToken: TOKEN,
      l1CustodyAddress: CUSTODY,
      l1TokenId: 'bc',
      minWrapRaw: 1_000_000n,
      maxUnwrapRaw: 500_000_000_000n,
      paused: false,
      ready: true,
    });
  });

  it('refuses a mismatched scale, token, contract, custody address or limit', () => {
    expect(normalizeBigBridgeAsset(asset({ decimals: 18 }))).toBeNull();
    expect(normalizeBigBridgeAsset(asset({ l1TokenId: 'usdt' }))).toBeNull();
    expect(normalizeBigBridgeAsset(asset({ bridge: { ...asset().bridge!, evmToken: '0x123' } }))).toBeNull();
    expect(normalizeBigBridgeAsset(asset({
      bridge: { ...asset().bridge!, l1CustodyAddress: 'CUSTODY' },
    }))).toBeNull();
    expect(normalizeBigBridgeAsset(asset({
      bridge: { ...asset().bridge!, chainId: 0 },
    }))).toBeNull();
    expect(normalizeBigBridgeAsset(asset({
      bridge: { ...asset().bridge!, minWrapRaw: '2000000', maxWrapRaw: '1000000' },
    }))).toBeNull();
    expect(normalizeBigBridgeAsset(asset({ bridge: undefined }))).toBeNull();
  });

  it('validates raw amounts per direction', () => {
    const parsed = normalizeBigBridgeAsset(asset())!;
    expect(bridgeAmountError(null, parsed, 'wrap')).toBe('invalid');
    expect(bridgeAmountError(0n, parsed, 'wrap')).toBe('empty');
    expect(bridgeAmountError(999_999n, parsed, 'wrap')).toBe('too-small');
    expect(bridgeAmountError(1_000_001n, parsed, 'wrap')).toBeNull();
    expect(bridgeAmountError(1_000_000n, parsed, 'unwrap')).toBe('too-small');
    expect(bridgeAmountError(10n ** 13n, parsed, 'unwrap')).toBe('too-large');
  });

  it('blocks actions while the issuer is not ready, paused or on another chain', () => {
    const parsed = normalizeBigBridgeAsset(asset())!;
    expect(bridgeActionBlocker(parsed, 'wrap')).toBeNull();
    expect(bridgeActionBlocker({ ...parsed, paused: true }, 'unwrap')).toBe('paused');
    expect(bridgeActionBlocker({ ...parsed, wrapReady: false }, 'wrap')).toBe('unavailable');
    // The unwrap direction has its own readiness; a wrap-only bridge must not
    // offer an address the L1 signer cannot pay.
    expect(bridgeActionBlocker({ ...parsed, unwrapReady: false }, 'unwrap')).toBe('unavailable');
    expect(bridgeActionBlocker({ ...parsed, unwrapReady: false }, 'wrap')).toBeNull();
    expect(bridgeActionBlocker(parsed, 'unwrap', 11155111)).toBe('wrong-network');
    expect(bridgeActionBlocker(parsed, 'unwrap', 1)).toBeNull();
  });

  it('accepts a paused/unready row without a custody address but not an open one', () => {
    const paused = asset({
      bridge: {
        ...asset().bridge!,
        l1CustodyAddress: '',
        paused: true,
        wrapReady: true,
      },
    });
    expect(normalizeBigBridgeAsset(paused)).toMatchObject({
      l1CustodyAddress: '', paused: true,
    });
    // The address is a payment target: an open wrap without one is unusable.
    expect(normalizeBigBridgeAsset(asset({
      bridge: { ...asset().bridge!, l1CustodyAddress: '', wrapReady: true, paused: false },
    }))).toBeNull();
    // A published but malformed address is never accepted.
    expect(normalizeBigBridgeAsset(asset({
      bridge: { ...asset().bridge!, l1CustodyAddress: 'CUSTODY', paused: true },
    }))).toBeNull();
  });

  it('re-checks a wrap against a fresh issuer read', () => {
    const parsed = normalizeBigBridgeAsset(asset())!;
    expect(checkWrapReadiness({
      amountRaw: 1_000_000n, expectedCustody: CUSTODY, fresh: parsed,
    })).toEqual({ ok: true });
    expect(checkWrapReadiness({
      amountRaw: 1_000_000n, expectedCustody: CUSTODY, fresh: null,
    })).toEqual({ ok: false, reason: 'unavailable' });
    expect(checkWrapReadiness({
      amountRaw: 1_000_000n,
      expectedCustody: CUSTODY,
      fresh: { ...parsed, paused: true },
    })).toEqual({ ok: false, reason: 'paused' });
    expect(checkWrapReadiness({
      amountRaw: 1_000_000n,
      expectedCustody: CUSTODY,
      fresh: { ...parsed, wrapReady: false },
    })).toEqual({ ok: false, reason: 'unavailable' });
    expect(checkWrapReadiness({
      amountRaw: 999_999n, expectedCustody: CUSTODY, fresh: parsed,
    })).toEqual({ ok: false, reason: 'amount' });
    expect(checkWrapReadiness({
      amountRaw: 1_000_000n,
      expectedCustody: CUSTODY,
      fresh: { ...parsed, l1CustodyAddress: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' },
    })).toEqual({ ok: false, reason: 'address-changed' });
    expect(checkWrapReadiness({
      amountRaw: 1_000_000n,
      expectedCustody: CUSTODY,
      fresh: { ...parsed, l1TokenId: 'usdt' },
    })).toEqual({ ok: false, reason: 'token-changed' });
  });

  it('re-checks an unwrap against a fresh issuer read', () => {
    const parsed = normalizeBigBridgeAsset(asset())!;
    const check = (over: Partial<typeof parsed> = {}, amountRaw = 2_000_000n) => checkUnwrapReadiness({
      amountRaw, expectedToken: parsed.evmToken, expectedChainId: 1,
      fresh: { ...parsed, ...over },
    });
    expect(check()).toEqual({ ok: true });
    expect(checkUnwrapReadiness({
      amountRaw: 2_000_000n, expectedToken: parsed.evmToken, expectedChainId: 1, fresh: null,
    })).toEqual({ ok: false, reason: 'unavailable' });
    expect(check({ paused: true })).toEqual({ ok: false, reason: 'paused' });
    expect(check({ unwrapReady: false })).toEqual({ ok: false, reason: 'unavailable' });
    // The issuer rotated its Ethereum chain after the page loaded: sending the
    // ERC-20 on the wallet's old chain cannot be settled.
    expect(check({ chainId: 11_155_111 })).toEqual({ ok: false, reason: 'wrong-network' });
    expect(check({ evmToken: '0x2222222222222222222222222222222222222222' }))
      .toEqual({ ok: false, reason: 'token-changed' });
    expect(check({}, 1_000_000n)).toEqual({ ok: false, reason: 'amount' });
    expect(check({}, 500_000_000_001n)).toEqual({ ok: false, reason: 'amount' });
  });

  it('uses the exact server memo spelling', () => {
    expect(wrapMemo('BIG', '1000000', 'acct')).toBe('wallet-redeem:v1:big:1000000:acct');
  });

  it('shows human BIG units, never the raw smallest-unit amount', () => {
    // The form parses 1 BIG to 1,000,000 raw. Rendering the raw value with a
    // "BIG" label on the confirm sheet overstates the transfer by 1,000,000×.
    expect(bridgeDisplayAmount(1_000_000n)).toBe('1');
    expect(bridgeDisplayAmount(1_500_000n)).toBe('1.5');
    expect(bridgeDisplayAmount(1_000_000_000_000n)).toBe('1,000,000');
    expect(bridgeDisplayAmount(1n)).toBe('0.000001');
  });

  it('gates an irreversible send on live status and mint headroom', () => {
    // A failed probe / broken invariant is unknown state: never send.
    expect(bridgeStatusGate({
      ok: false, direction: 'unwrap', amountRaw: 1_000_000n,
    })).toBe('unverified');
    expect(bridgeStatusGate({
      ok: true, probeError: 'rpc down', direction: 'wrap', amountRaw: 1_000_000n,
      wrapHeadroomRaw: 10n ** 12n,
    })).toBe('unverified');
    // A wrap needs known headroom; an issuer that does not publish it cannot be
    // trusted to fit this mint under the contract cap.
    expect(bridgeStatusGate({
      ok: true, direction: 'wrap', amountRaw: 1_000_000n, wrapHeadroomRaw: null,
    })).toBe('unknown');
    expect(bridgeStatusGate({
      ok: true, direction: 'wrap', amountRaw: 1_000_001n, wrapHeadroomRaw: 1_000_000n,
    })).toBe('cap');
    expect(bridgeStatusGate({
      ok: true, direction: 'wrap', amountRaw: 1_000_000n, wrapHeadroomRaw: 1_000_000n,
    })).toBeNull();
    // An unwrap does not consume mint capacity.
    expect(bridgeStatusGate({
      ok: true, direction: 'unwrap', amountRaw: 10n ** 12n, wrapHeadroomRaw: 0n,
    })).toBeNull();
  });
});
