import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchTimeoutError } from '@/lib/eth/http';

const mocks = vi.hoisted(() => {
  const store = new Map<string, string>();
  const defaults = { apiUrl: '', issuerAddress: '', minUsdt: '', apiToken: '' };
  return { store, defaults };
});

vi.mock('@/storage', () => ({
  device: {
    get: (key: string[]) => mocks.store.get(key.join('.')),
    set: (key: string[], value: string) => { mocks.store.set(key.join('.'), value); },
    remove: (key: string[]) => { mocks.store.delete(key.join('.')); },
  },
}));

// Getters so each test can change the build-time defaults.
vi.mock('@/constants/app', () => ({
  get ISSUER_API_URL() { return mocks.defaults.apiUrl; },
  get ISSUER_DEPOSIT_ADDRESS() { return mocks.defaults.issuerAddress; },
  get ISSUER_MIN_USDT() { return mocks.defaults.minUsdt; },
  get ISSUER_API_TOKEN() { return mocks.defaults.apiToken; },
}));

import {
  getBridgeDeposits, getBridgeSettings, getDepositAddress, getIssuerAssets, isBridgeConfigured,
  setBridgeSettings,
  IssuerHttpError, IssuerResponseError,
} from '../ethBridge';

beforeEach(() => {
  mocks.store.clear();
  mocks.defaults.apiUrl = '';
  mocks.defaults.issuerAddress = '';
  mocks.defaults.minUsdt = '';
  mocks.defaults.apiToken = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('USDT bridge settings', () => {
  it('is unconfigured without the issuer API, even with a legacy address', () => {
    expect(isBridgeConfigured()).toBe(false);
    expect(getBridgeSettings()).toEqual({ apiUrl: '', issuerAddress: '', minUsdt: '', apiToken: '' });
    // A stored shared address cannot attribute a deposit, so it is not "configured".
    mocks.defaults.issuerAddress = '0x1111111111111111111111111111111111111111';
    expect(isBridgeConfigured()).toBe(false);
  });

  it('uses the build-time defaults without any user input', () => {
    mocks.defaults.apiUrl = 'https://issuer.example/api';
    mocks.defaults.issuerAddress = '0x1111111111111111111111111111111111111111';
    mocks.defaults.minUsdt = '10';

    expect(isBridgeConfigured()).toBe(true);
    expect(getBridgeSettings()).toEqual({
      apiUrl: 'https://issuer.example/api',
      issuerAddress: '0x1111111111111111111111111111111111111111',
      minUsdt: '10',
      apiToken: '',
    });
  });

  it('lets a device override win over the default, field by field', () => {
    mocks.defaults.apiUrl = 'https://issuer.example/api';
    mocks.defaults.issuerAddress = '0x1111111111111111111111111111111111111111';

    setBridgeSettings({ issuerAddress: ' 0x2222222222222222222222222222222222222222 ' });
    expect(getBridgeSettings()).toEqual({
      // untouched by the override → still the build-time default
      apiUrl: 'https://issuer.example/api',
      issuerAddress: '0x2222222222222222222222222222222222222222',
      minUsdt: '',
      apiToken: '',
    });
  });

  it('keeps working when only the status API is configured', () => {
    mocks.defaults.apiUrl = 'https://issuer.example/api';
    expect(isBridgeConfigured()).toBe(true);
  });

  it('sends the bearer token to the issuer API', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    mocks.defaults.apiToken = 'secret';
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ address: '0x1111111111111111111111111111111111111111' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await getDepositAddress('l1-account', 'usdt');
    expect(result?.address).toBe('0x1111111111111111111111111111111111111111');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://issuer.example/deposit-address?account=l1-account&assetId=usdt',
      // A bounded `signal` is added so a stalled issuer cannot hang a screen.
      expect.objectContaining({ headers: { authorization: 'Bearer secret' } }),
    );
    vi.unstubAllGlobals();
  });

  it('rejects a malformed or poisoned deposit address before it can be copied', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    for (const address of ['not-an-address', '0x1234', '0x52908400098527886E0F7030069857D2E4169Ee7']) {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        json: async () => ({ address }),
      })));
      await expect(getDepositAddress('l1-account', 'usdt')).rejects.toThrow();
    }
    vi.unstubAllGlobals();
  });

  it('normalizes a valid deposit address to its EIP-55 form', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ address: '0x52908400098527886e0f7030069857d2e4169ee7' }),
    })));
    await expect(getDepositAddress('l1-account', 'usdt'))
      .resolves.toMatchObject({ address: '0x52908400098527886E0F7030069857D2E4169EE7' });
    vi.unstubAllGlobals();
  });

  it('returns the ERC-20 rail contract and chain when the issuer names one', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        address: '0x52908400098527886e0f7030069857d2e4169ee7',
        contract: USDC.toLowerCase(),
        chain: 'ethereum',
        label: 'USDC (Ethereum)',
      }),
    })));
    await expect(getDepositAddress('l1-account', 'usd')).resolves.toMatchObject({
      contract: USDC,
      chain: 'ethereum',
      label: 'USDC (Ethereum)',
    });
    // A malformed contract must not be shown as the token to send.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ address: '0x52908400098527886E0F7030069857D2E4169EE7', contract: '0x1234' }),
    })));
    await expect(getDepositAddress('l1-account', 'usd')).rejects.toThrow(/invalid token contract/);
    vi.unstubAllGlobals();
  });

  it('surfaces the issuer reason when no deposit address can be handed out', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'static EVM deposits are not creditable: enable per-user' }),
    })));

    await expect(getDepositAddress('l1-account', 'usdt'))
      .rejects.toThrow(/enable per-user/);
    vi.unstubAllGlobals();
  });

  it('scopes deposit history to the requested chain', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example/';
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ hash: '0xabc', status: 'credited' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getBridgeDeposits('0xaccount', 'usd', 'ethereum'))
      .resolves.toEqual([{ hash: '0xabc', status: 'credited' }]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0]))
      .toContain('/deposits?account=0xaccount&assetId=usd&chain=ethereum');

    await getBridgeDeposits('0xaccount', 'usd');
    expect(String((fetchMock.mock.calls[1] as unknown[])[0])).not.toContain('chain=');
    vi.unstubAllGlobals();
  });

  it('carries the HTTP status so a configuration error can be told from an outage', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    for (const status of [401, 403, 404]) {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: false,
        status,
        json: async () => ({ error: 'not found' }),
      })));
      const error = await getDepositAddress('l1-account', 'usdt').catch((e) => e);
      expect(error).toBeInstanceOf(IssuerHttpError);
      expect((error as IssuerHttpError).status).toBe(status);
    }
    vi.unstubAllGlobals();
  });

  it('types a malformed returned address as a non-retryable response error', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ address: 'not-an-address' }),
    })));
    const error = await getDepositAddress('l1-account', 'usdt').catch((e) => e);
    expect(error).toBeInstanceOf(IssuerResponseError);
    vi.unstubAllGlobals();
  });

  it('never hands out the static issuer address, which the issuer cannot credit', async () => {
    // A shared ERC-20 address has no memo, so a deposit there has no attributable
    // owner. Showing it would let the user send USDT that is never credited.
    mocks.defaults.issuerAddress = '0x1111111111111111111111111111111111111111';
    await expect(getDepositAddress('l1-account', 'usdt')).resolves.toBeNull();

    // The API answering without an address is the same case.
    mocks.defaults.apiUrl = 'https://issuer.example';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })));
    await expect(getDepositAddress('l1-account', 'usdt')).resolves.toBeNull();
    vi.unstubAllGlobals();
  });

  it('times out when the issuer sends headers and then stalls the body', async () => {
    // A plain AbortController cleared as soon as `fetch()` resolved left
    // `res.json()` pending forever; the deadline must cover the body read.
    vi.useFakeTimers();
    mocks.defaults.apiUrl = 'https://issuer.example';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    })));

    const settled = getDepositAddress('l1-account', 'usdt').then(
      () => 'resolved',
      (error) => error
    );
    await vi.advanceTimersByTimeAsync(9_999);
    let done = false;
    void settled.then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await settled;
    expect(error).toBeInstanceOf(FetchTimeoutError);
  });

  it('drops malformed issuer asset rows instead of crashing the redeem card', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    const valid = {
      assetId: 'usdt',
      symbol: 'USDT',
      decimals: 6,
      l1TokenId: '0xaaaa',
      redemptionAddress: '0x52908400098527886e0f7030069857d2e4169ee7',
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        items: [
          valid,
          { ...valid, assetId: 'noDecimals', decimals: undefined },
          { ...valid, assetId: 'stringDecimals', decimals: '6' },
          { ...valid, assetId: 'numericToken', l1TokenId: 42 },
          { ...valid, assetId: 'badAddress', redemptionAddress: '0x1234' },
          // `null` cannot be normalized to a checksum address either.
          { ...valid, assetId: 'poisonedAddress', redemptionAddress: '0x52908400098527886E0F7030069857D2E4169Ee7' },
        ],
      }),
    })));

    const rows = await getIssuerAssets();
    expect(rows.map((r) => r.assetId)).toEqual(['usdt']);
    // Valid rows are normalized before the screen can copy/pay them.
    expect(rows[0].redemptionAddress).toBe('0x52908400098527886E0F7030069857D2E4169EE7');
    vi.unstubAllGlobals();
  });

  it('accepts the base58 L1 address the issuer actually publishes', async () => {
    mocks.defaults.apiUrl = 'https://issuer.example';
    const valid = {
      assetId: 'big',
      symbol: 'BIG',
      decimals: 6,
      l1TokenId: 'bc',
      redemptionAddress: '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3',
      bridge: {
        evmToken: '0x52908400098527886E0F7030069857D2E4169EE7',
        l1CustodyAddress: '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3',
        chainId: 1,
        minWrapRaw: '1000000', maxWrapRaw: '1000000000000',
        minUnwrapRaw: '1000000', maxUnwrapRaw: '1000000000000',
        l1FeeFloatRaw: '0', paused: false, ready: true,
        wrapReady: true, unwrapReady: true,
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [valid] }),
    })));
    const rows = await getIssuerAssets();
    expect(rows).toHaveLength(1);
    expect(rows[0].redemptionAddress).toBe('1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3');
    expect(rows[0].bridge).toMatchObject({
      l1CustodyAddress: '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3',
      chainId: 1,
      wrapReady: true,
      unwrapReady: true,
    });

    // A malformed custody address is not a payment target; drop the block.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        items: [{ ...valid, bridge: { ...valid.bridge, l1CustodyAddress: 'CUSTODY' } }],
      }),
    })));
    const invalid = await getIssuerAssets();
    expect(invalid[0]?.bridge).toBeUndefined();
    vi.unstubAllGlobals();
  });
});
