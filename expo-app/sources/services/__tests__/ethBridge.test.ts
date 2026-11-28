import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  getBridgeSettings, getDepositAddress, isBridgeConfigured, setBridgeSettings,
} from '../ethBridge';

beforeEach(() => {
  mocks.store.clear();
  mocks.defaults.apiUrl = '';
  mocks.defaults.issuerAddress = '';
  mocks.defaults.minUsdt = '';
  mocks.defaults.apiToken = '';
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
});
