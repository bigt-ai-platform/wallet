import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

vi.mock('@/constants/app', () => ({
  get ISSUER_API_URL() { return mocks.defaults.apiUrl; },
  get ISSUER_DEPOSIT_ADDRESS() { return mocks.defaults.issuerAddress; },
  get ISSUER_MIN_USDT() { return mocks.defaults.minUsdt; },
  get ISSUER_API_TOKEN() { return mocks.defaults.apiToken; },
}));

import {
  createBigBuyOrder, getBigBuyConfig, getBigBuyOrder, getBigBuyOrders,
} from '../bigBuy';
import { IssuerHttpError } from '../ethBridge';

const CONFIG = {
  enabled: true,
  ready: true,
  symbol: 'BIG',
  assetId: 'big-sale',
  l1TokenId: 'bc',
  decimals: 6,
  provider: 'stripe',
  method: 'wechat_pay',
  currency: 'CNY',
  priceRawPerBig: '10000',
  minAmountRaw: '1000000',
  maxAmountRaw: '10000000000',
};

const ORDER = {
  orderId: 'bigbuy_1',
  account: '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3',
  assetId: 'big-sale',
  symbol: 'BIG',
  l1TokenId: 'bc',
  decimals: 6,
  provider: 'stripe',
  method: 'wechat_pay',
  currency: 'CNY',
  amountRaw: '100000000',
  bigAmountRaw: '10000000000',
  priceRawPerBig: '10000',
  status: 'requires_action',
  checkoutUrl: 'https://checkout.stripe.test/cs_1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  mocks.store.clear();
  mocks.defaults.apiUrl = 'https://issuer.example';
  mocks.defaults.issuerAddress = '';
  mocks.defaults.minUsdt = '';
  mocks.defaults.apiToken = 'secret';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('BIG buy issuer client', () => {
  it('loads and validates the configuration with the bearer token', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => CONFIG }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getBigBuyConfig()).resolves.toMatchObject({
      ready: true, priceRawPerBig: 10_000n, minRaw: 1_000_000n,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://issuer.example/big-buy/config',
      expect.objectContaining({ headers: { authorization: 'Bearer secret' } }),
    );
  });

  it('creates an order with the CNY amount and idempotency key', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true, status: 200, json: async () => ORDER,
    }));
    vi.stubGlobal('fetch', fetchMock);
    const order = await createBigBuyOrder({
      account: ORDER.account, amount: '100', idempotencyKey: 'key-1',
    });
    expect(order).toMatchObject({
      orderId: 'bigbuy_1',
      amountRaw: 100_000_000n,
      bigAmountRaw: 10_000_000_000n,
    });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://issuer.example/big-buy/orders');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      account: ORDER.account, amount: '100', idempotencyKey: 'key-1',
    });
    expect(init.headers).toMatchObject({
      authorization: 'Bearer secret', 'content-type': 'application/json',
    });
  });

  it('reads one order scoped to the account and lists recent orders', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('limit=5') ? { items: [ORDER] } : ORDER),
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getBigBuyOrder('bigbuy_1', ORDER.account))
      .resolves.toMatchObject({ orderId: 'bigbuy_1' });
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      `/big-buy/orders/bigbuy_1?account=${encodeURIComponent(ORDER.account)}`,
    );
    await expect(getBigBuyOrders(ORDER.account, 5))
      .resolves.toHaveLength(1);
  });

  it('surfaces the issuer reason and rejects a malformed order', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'account must be a valid base58 address' }),
    })));
    const error = await createBigBuyOrder({ account: 'bad', amount: '100' }).catch((e) => e);
    expect(error).toBeInstanceOf(IssuerHttpError);
    expect((error as IssuerHttpError).status).toBe(400);
    expect((error as Error).message).toMatch(/base58/);

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ...ORDER, currency: 'USD' }),
    })));
    await expect(getBigBuyOrder('bigbuy_1', ORDER.account)).rejects.toThrow(/invalid BIG purchase order/);
  });
});
