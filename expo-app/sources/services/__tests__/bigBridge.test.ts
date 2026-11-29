import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ store: new Map<string, string>(), apiUrl: 'https://issuer.test' }));

vi.mock('@/storage', () => ({
  device: {
    get: (key: string[]) => mocks.store.get(key.join('.')),
    set: (key: string[], value: string) => { mocks.store.set(key.join('.'), value); },
    remove: (key: string[]) => { mocks.store.delete(key.join('.')); },
  },
}));

vi.mock('@/constants/app', () => ({
  get ISSUER_API_URL() { return mocks.apiUrl; },
  get ISSUER_DEPOSIT_ADDRESS() { return ''; },
  get ISSUER_MIN_USDT() { return ''; },
  get ISSUER_API_TOKEN() { return 'token'; },
}));

import { getBigBridgeAsset, getBigBridgeStatus } from '../bigBridge';

const TOKEN = '0x1234567890AbcdEF1234567890aBcdef12345678';
const CUSTODY = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  mocks.store.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BIG bridge issuer reads', () => {
  it('resolves the bridge asset from /assets', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      items: [{
        assetId: 'big', symbol: 'BIG', decimals: 6, l1TokenId: 'bc',
        bridge: {
          evmToken: TOKEN, l1CustodyAddress: CUSTODY, chainId: 1,
          minWrapRaw: '1000000', maxWrapRaw: '1000000000000',
          minUnwrapRaw: '1000000', maxUnwrapRaw: '1000000000000',
          l1FeeFloatRaw: '0', paused: false, ready: true,
          wrapReady: true, unwrapReady: true,
        },
      }],
    })));

    const asset = await getBigBridgeAsset();
    expect(asset).toMatchObject({
      assetId: 'big', evmToken: TOKEN, l1CustodyAddress: CUSTODY, ready: true,
    });
  });

  it('keeps a paused asset usable without a withdrawn custody address', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      items: [{
        assetId: 'big', symbol: 'BIG', decimals: 6, l1TokenId: 'bc',
        bridge: {
          evmToken: TOKEN, chainId: 1,
          minWrapRaw: '1000000', maxWrapRaw: '1000000000000',
          minUnwrapRaw: '1000000', maxUnwrapRaw: '1000000000000',
          l1FeeFloatRaw: '0', paused: true, ready: true,
          wrapReady: true, unwrapReady: true,
        },
      }],
    })));
    const asset = await getBigBridgeAsset();
    expect(asset).toMatchObject({ paused: true, l1CustodyAddress: '' });
    expect(asset?.wrapReady).toBe(true);
  });

  it('returns null rather than a half-valid asset', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      items: [{
        assetId: 'big', symbol: 'BIG', decimals: 6, l1TokenId: 'bc',
        bridge: { evmToken: 'nope', l1CustodyAddress: CUSTODY, minWrapRaw: '1' },
      }],
    })));
    expect(await getBigBridgeAsset()).toBeNull();
  });

  it('reads bridge status and refuses a malformed response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      assetId: 'big', reserveRaw: '10', supplyRaw: '10', onChainTotalSupply: '10',
      erc20CustodyRaw: '0', pendingWrapRaw: '0',
      admittedWrapRaw: '0', effectiveSupplyCapRaw: '100', wrapHeadroomRaw: '100',
      l1CustodyBalanceRaw: '20',
      paused: false,
      invariant: {
        supplyMatches: true, supplyWithinFlight: true, custodyCovers: true, ok: true,
      },
      bridge: {
        evmToken: TOKEN, l1CustodyAddress: CUSTODY, chainId: 1,
        minWrapRaw: '1', maxWrapRaw: '2', minUnwrapRaw: '1', maxUnwrapRaw: '2',
        wrapReady: true, unwrapReady: true, paused: false,
      },
    })));
    const status = await getBigBridgeStatus();
    expect(status.invariant.ok).toBe(true);
    expect(status.bridge).toMatchObject({ chainId: 1, wrapReady: true, unwrapReady: true });
    expect(status).toMatchObject({
      admittedWrapRaw: '0', effectiveSupplyCapRaw: '100', wrapHeadroomRaw: '100',
    });

    // A current issuer publishes the exact cap-reserving input it used for the
    // headroom; it is optional so an older issuer still parses.
    vi.stubGlobal('fetch', vi.fn(async () => json({
      assetId: 'big', reserveRaw: '10', supplyRaw: '10', onChainTotalSupply: '10',
      erc20CustodyRaw: '0', pendingWrapRaw: '0', admittedWrapRaw: '0',
      capReservingWrapRaw: '30', effectiveSupplyCapRaw: '100', wrapHeadroomRaw: '70',
      l1CustodyBalanceRaw: '20',
      paused: false,
      invariant: {
        supplyMatches: true, supplyWithinFlight: true, custodyCovers: true, ok: true,
      },
      bridge: {
        evmToken: TOKEN, l1CustodyAddress: CUSTODY, chainId: 1,
        minWrapRaw: '1', maxWrapRaw: '2', minUnwrapRaw: '1', maxUnwrapRaw: '2',
        wrapReady: true, unwrapReady: true, paused: false,
      },
    })));
    const withReserve = await getBigBridgeStatus();
    expect(withReserve.capReservingWrapRaw).toBe('30');
    expect(withReserve.wrapHeadroomRaw).toBe('70');

    // A partial response must fail the read, not crash the screen on render.
    vi.stubGlobal('fetch', vi.fn(async () => json({ assetId: 'big' })));
    await expect(getBigBridgeStatus()).rejects.toThrow(/invalid bridge status/);
    vi.stubGlobal('fetch', vi.fn(async () => json({
      assetId: 'big', reserveRaw: '10', supplyRaw: '10',
    })));
    await expect(getBigBridgeStatus()).rejects.toThrow(/invalid bridge status/);
  });

  it('never reports a failed on-chain probe as agreement', async () => {
    const base = {
      assetId: 'big', reserveRaw: '10', supplyRaw: '10', onChainTotalSupply: null,
      erc20CustodyRaw: null, pendingWrapRaw: '0', pendingUnwrapRaw: '0',
      admittedWrapRaw: '0', effectiveSupplyCapRaw: null, wrapHeadroomRaw: null,
      l1CustodyBalanceRaw: null,
      paused: false,
      invariant: {
        supplyMatches: null, supplyWithinFlight: null, custodyCovers: null, ok: true,
      },
      bridge: {
        evmToken: TOKEN, l1CustodyAddress: CUSTODY, chainId: 1,
        minWrapRaw: '1', maxWrapRaw: '2', minUnwrapRaw: '1', maxUnwrapRaw: '2',
        wrapReady: true, unwrapReady: true, paused: false,
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => json({ ...base, probeError: 'rpc down' })));
    const status = await getBigBridgeStatus();
    expect(status.probeError).toBe('rpc down');
    // Even if a buggy issuer says `ok: true`, a probe error cannot be agreement.
    expect(status.invariant.ok).toBe(false);

    vi.stubGlobal('fetch', vi.fn(async () => json(base)));
    const clean = await getBigBridgeStatus();
    expect(clean.probeError).toBeUndefined();
    expect(clean.invariant.ok).toBe(true);
  });

  it('accepts an issuer that predates pendingUnwrapRaw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      assetId: 'big', reserveRaw: '10', supplyRaw: '10', onChainTotalSupply: '10',
      erc20CustodyRaw: '0', pendingWrapRaw: '0', l1CustodyBalanceRaw: '20',
      paused: false,
      invariant: {
        supplyMatches: true, supplyWithinFlight: true, custodyCovers: true, ok: true,
      },
      bridge: {
        evmToken: TOKEN, l1CustodyAddress: CUSTODY, chainId: 1,
        minWrapRaw: '1', maxWrapRaw: '2', minUnwrapRaw: '1', maxUnwrapRaw: '2',
        wrapReady: true, unwrapReady: true, paused: false,
      },
    })));
    expect((await getBigBridgeStatus()).pendingUnwrapRaw).toBe('0');
    const old = await getBigBridgeStatus();
    expect(old.admittedWrapRaw).toBe('0');
    expect(old.effectiveSupplyCapRaw).toBeNull();
    // Unknown headroom disables a wrap in the screen, but an unwrap still works.
    expect(old.wrapHeadroomRaw).toBeNull();
  });
});
