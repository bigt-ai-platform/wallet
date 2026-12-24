import { test, expect, type Page, type Route } from '@playwright/test';

/**
 * Direct BIG purchase screen with a same-origin issuer mock. No chain, no
 * funds, and no Stripe call: the spec asserts the screen only offers the
 * server-published CNY/WeChat Pay quote, opens the hosted Checkout URL, and
 * follows the order from requires_action to the completed L1 payout.
 */

const EC_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const EC_PUB = '024e3b81af9c2234cad09d679ce6035ed1392347ce64ce405f5dcd36228a25de6e';
const EC_ADDRESS = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';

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
  priceCnyPerBig: '0.01',
  minAmountRaw: '1000000',
  maxAmountRaw: '10000000000',
  minAmount: '1',
  maxAmount: '10000',
  feeBps: 500,
  feeFixedRaw: '2000000',
};

function order(status: string, extra: Record<string, unknown> = {}) {
  return {
    orderId: 'bigbuy_1',
    account: EC_ADDRESS,
    assetId: 'big-sale',
    symbol: 'BIG',
    l1TokenId: 'bc',
    decimals: 6,
    provider: 'stripe',
    method: 'wechat_pay',
    currency: 'CNY',
    amountRaw: '100000000',
    amount: '100',
    feeRaw: '7370000',
    fee: '7.37',
    chargeRaw: '107370000',
    charge: '107.37',
    bigAmountRaw: '10000000000',
    bigAmount: '10000',
    priceRawPerBig: '10000',
    priceCnyPerBig: '0.01',
    status,
    checkoutUrl: 'https://checkout.stripe.test/cs_big_1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

async function injectWallet(page: Page) {
  await page.addInitScript(
    ([key, pub, address]) => {
      const wallet = {
        keys: [{ address, pubkey: pub, privateKey: key, keyType: 'EC', network: 'Main' }],
      };
      localStorage.setItem('device.walletEncryptedContent', JSON.stringify(wallet));
      localStorage.setItem('device.walletAddress', address);
      localStorage.setItem(
        'eth.bridge',
        JSON.stringify({ apiUrl: `${window.location.origin}/issuer`, apiToken: '' }),
      );
      (window as unknown as { __opened: string[] }).__opened = [];
      window.open = ((url: string) => {
        (window as unknown as { __opened: string[] }).__opened.push(String(url));
        return null;
      }) as typeof window.open;
    },
    [EC_KEY, EC_PUB, EC_ADDRESS] as const,
  );
}

function bigBuyConfigRoute(config: Record<string, unknown>) {
  return (route: Route) => route.fulfill({ json: config });
}

async function openBuyBig(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /^(Open navigation menu|Menu)$/ }).first().click();
  const item = page.getByTestId('sidebar').getByRole('button', { name: 'Buy BIG', exact: true });
  await expect(item).toBeVisible({ timeout: 10_000 });
  await item.click();
  await expect(page.getByTestId('buy-big-screen')).toBeAttached({ timeout: 20_000 });
}

test.describe('direct BIG purchase', () => {
  test('quotes CNY, opens Stripe Checkout, and follows the order to the payout', async ({ page }) => {
    await injectWallet(page);
    let currentStatus = 'requires_action';
    let posted: Record<string, unknown> | undefined;

    await page.route('**/issuer/big-buy/config', bigBuyConfigRoute(CONFIG));
    await page.route('**/issuer/big-buy/orders', async (route) => {
      if (route.request().method() === 'POST') {
        posted = route.request().postDataJSON() as Record<string, unknown>;
        return route.fulfill({ json: order('requires_action') });
      }
      return route.fulfill({ json: { items: [order(currentStatus)] } });
    });
    await page.route('**/issuer/big-buy/orders/bigbuy_1?*', async (route) => {
      const extra = currentStatus === 'completed'
        ? { payoutTxHash: 'big-payout-tx-hash', operationId: 'op_big_1' }
        : {};
      return route.fulfill({ json: order(currentStatus, extra) });
    });

    await openBuyBig(page);
    await expect(page.getByTestId('buy-big-price')).toContainText('0.01');
    await expect(page.getByTestId('buy-big-limits')).toContainText('10,000');
    await expect(page.getByTestId('buy-big-account')).toContainText(EC_ADDRESS);

    await page.getByTestId('buy-big-amount').fill('100');
    await expect(page.getByTestId('buy-big-receive')).toContainText('10,000');
    await expect(page.getByTestId('buy-big-fee')).toContainText('7.37');
    await expect(page.getByTestId('buy-big-total')).toContainText('107.37');
    await page.getByTestId('buy-big-submit').click();

    await expect(page.getByTestId('buy-big-order')).toBeVisible();
    await expect(page.getByTestId('buy-big-order-status')).toBeVisible();
    expect(posted).toMatchObject({ account: EC_ADDRESS, amount: '100' });
    expect(typeof posted?.idempotencyKey).toBe('string');
    const opened = await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    );
    expect(opened).toContain('https://checkout.stripe.test/cs_big_1');
    // The checkout button reopens the same hosted session.
    await page.getByTestId('buy-big-checkout').click();
    const reopened = await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    );
    expect(reopened.filter((u) => u === 'https://checkout.stripe.test/cs_big_1')).toHaveLength(2);

    // The issuer confirms the Stripe capture and then the L1 payout; neither is
    // inferred from the browser return URL.
    currentStatus = 'paid';
    await page.getByTestId('buy-big-refresh').click();
    await expect(page.getByTestId('buy-big-order-status')).toBeVisible();
    await expect(page.getByTestId('buy-big-payout-tx')).toHaveCount(0);

    currentStatus = 'completed';
    await page.getByTestId('buy-big-refresh').click();
    await expect(page.getByTestId('buy-big-payout-tx'))
      .toHaveText('big-payout-tx-hash');
    await expect(page.getByTestId('buy-big-notice')).toBeVisible();
  });

  test('shows the server reason instead of offering a purchase when unready', async ({ page }) => {
    await injectWallet(page);
    await page.route('**/issuer/big-buy/config', bigBuyConfigRoute({
      ...CONFIG, ready: false, reason: 'Stripe is not configured',
    }));
    await openBuyBig(page);
    await expect(page.getByTestId('buy-big-unavailable')).toBeVisible();
    await expect(page.getByTestId('buy-big-reason')).toHaveText('Stripe is not configured');
    await expect(page.getByTestId('buy-big-submit')).toHaveCount(0);
  });
});
