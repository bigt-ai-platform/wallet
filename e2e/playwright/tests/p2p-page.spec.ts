import { test, expect } from '@playwright/test';
import path from 'node:path';
import { waitForApp, getElement, clickTab, createWallet, importPlainOldWallet } from '../helpers';
import type { P2pOrder } from '../../../expo-app/sources/services/p2p';

/**
 * P2P trading page (sources/screens/p2p/P2pScreen.tsx).
 *
 * The page is reachable from the sidebar (label "P2P") and either shows the
 * order book / create form (when EXPO_PUBLIC_P2P_ENGINE_URL is baked into the
 * web build) or a not-configured notice (the default e2e build, where
 * IS_DEV is false and no engine URL is set). Both are valid mounts; the smoke
 * test asserts the route renders and the edge state is handled, not a stub.
 */
test.describe('P2P Page', () => {
  for (const width of [390, 1440]) {
    test(`searches fixture ads and validates partial fills at ${width}px`, async ({ page }, testInfo) => {
      test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
      await page.setViewportSize({ width, height: 900 });
      const sell: P2pOrder = {
        orderId: 'search-sell', type: 'limit_sell', sellerDid: 'did:pq:alice',
        giveToken: 'USDT', giveAmount: '100', remainingGive: '25', giveChain: 'L0',
        wantCurrency: 'CNY', wantAmount: '700', wantRail: 'wechat', wantRails: ['wechat', 'alipay'],
        minOrder: '70', maxOrder: '140',
        validUntil: Math.floor(Date.now() / 1000) + 3600, status: 'ACTIVE', createdAt: 1,
        funds: { checked: true, sufficient: true },
      };
      const orders: P2pOrder[] = [
        sell,
        { ...sell, orderId: 'other-sell', giveToken: 'BIG', sellerDid: 'did:pq:bob', wantRails: ['wechat'] },
        { ...sell, orderId: 'search-buy', type: 'limit_buy', sellerDid: 'did:pq:carol', funds: undefined },
      ];
      await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders } }));
      await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay'] } }));
      // A saved WeChat collection profile is required to trade through a fiat
      // channel; the details stay private (only a matched counterparty sees them).
      await page.route('**/profiles/mine', (route) => route.fulfill({
        json: { profiles: [{
          sellerDid: 'did:pq:self', method: 'wechat', accountName: 'Self',
          account: 'self-wechat', updatedAt: 1,
        }] },
      }));
      // E2E builds auto-approve the important-transaction gate
      // (EXPO_PUBLIC_E2E_AUTOCONFIRM), so a buy goes straight to its signed
      // match request — mock the match and the post-match swap refresh.
      await page.route('**/orders/search-sell/match', (route) => route.fulfill({
        json: { swapId: 'swap-fixture', status: 'MATCHED', escrowAddress: 'fixture-escrow' },
      }));
      await page.route('**/swaps/mine', (route) => route.fulfill({ json: { swaps: [] } }));
      await createWallet(page, 'P2pFixturePassword123');
      await clickTab(page, 'P2P');
      const search = page.getByTestId('p2p-book-search');
      const count = page.getByTestId('p2p-book-count');
      await expect(count).toHaveText('2 / 2 ads');
      // Ads are folders: the terms and the take panel stay folded until the
      // summary row is opened.
      await expect(page.getByTestId('p2p-order-0-limit')).toHaveCount(0);
      await page.getByTestId('p2p-order-0-toggle').click();
      await expect(page.getByTestId('p2p-order-0-limit')).toContainText('Advertised: 25 USDT');
      await expect(page.getByTestId('p2p-order-0-funds')).toHaveText('Funds verified');
      // The ad shows when it was listed and when it expires (local time).
      await expect(page.getByTestId('p2p-order-0-time')).toContainText('Listed');
      await expect(page.getByTestId('p2p-order-0-time')).toContainText('Expires');
      await expect(page.getByTestId('p2p-order-1')).toBeVisible();
      await expect(page.getByTestId('p2p-buy-fill')).toHaveValue('25');
      const fill = page.getByTestId('p2p-buy-fill');
      const feedback = page.getByTestId('p2p-fill-feedback');
      const confirm = page.getByTestId('p2p-buy-confirm');
      await expect(feedback).toHaveText('Maximum trade: 140 CNY.');
      await expect(confirm).toBeDisabled();
      await fill.fill('26');
      await expect(feedback).toContainText('up to 25 USDT');
      await expect(confirm).toBeDisabled();
      await fill.fill('9');
      await expect(feedback).toHaveText('Minimum trade: 70 CNY.');
      await expect(confirm).toBeDisabled();
      await fill.fill('10');
      await expect(feedback).toHaveText('10 USDT for 70 CNY');
      await expect(confirm).toBeEnabled();
      // 20 USDT = 140 CNY sits inside [70, 140], but it would leave only 5 USDT
      // (35 CNY) behind — under the ad's 70 CNY minimum — so the ad cannot be
      // split that way: the buyer must leave at least minOrder or take the whole
      // remainder (see checkP2pFill in p2p-protocol).
      await fill.fill('20');
      await expect(feedback).toHaveText('Leave at least 70 CNY or take the full remainder.');
      await expect(confirm).toBeDisabled();
      // 15 USDT = 105 CNY leaves exactly 10 USDT (70 CNY) behind — allowed.
      await fill.fill('15');
      await expect(feedback).toHaveText('15 USDT for 105 CNY');
      await expect(confirm).toBeEnabled();
      for (const invalidFiat of ['0', '-1', 'abc']) {
        await page.getByTestId('p2p-buy-fill-fiat').fill(invalidFiat);
        await expect(feedback).toContainText('greater than 0 and up to 25 USDT');
        await expect(confirm).toBeDisabled();
      }
      await page.getByTestId('p2p-buy-fill-fiat').fill('87.5');
      await expect(fill).toHaveValue('12.5');
      await expect(feedback).toHaveText('12.5 USDT for 87.5 CNY');
      await page.getByTestId('p2p-buy-recv').fill('fixture-receive-address');
      // Snapshot the fill panel while the ad is still selected.
      await feedback.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`p2p-fill-${width}.png`) });
      // No confirm sheet in an e2e build (the gate auto-approves), so the click
      // posts the signed match straight away: assert the payload the engine
      // would receive, then the success notice.
      const matchRequest = page.waitForRequest((r) => r.url().includes('/orders/search-sell/match'));
      await confirm.click();
      const payload = (await matchRequest).postDataJSON();
      expect(payload.fillAmount).toBe('12.5');
      expect(payload.receiveAddress).toBe('fixture-receive-address');
      expect(payload.rail).toBe('wechat');
      await expect(page.getByTestId('p2p-notice')).toContainText('swap-fixture');
      await page.screenshot({ path: testInfo.outputPath(`p2p-fill-confirm-${width}.png`) });
      // A successful match leaves the screen on My Orders — go to the Search
      // tab, which covers all ads (both sides) and keeps its own query.
      await page.getByTestId('p2p-tab-search').click();
      await expect(search).toBeVisible();
      await expect(count).toHaveText('3 / 3 ads');
      await search.fill('  usdt CNY alipay alice ');
      await expect(count).toHaveText('1 / 3 ads');
      await search.fill('EUR');
      await expect(count).toHaveText('0 / 3 ads');
      await expect(page.getByTestId('p2p-book-empty')).toHaveText('No matches');
      await page.getByTestId('p2p-book-clear').click();
      await expect(search).toHaveValue('');
      await expect(count).toHaveText('3 / 3 ads');
      await expect(page.getByTestId('p2p-buy-fill')).toHaveCount(0);
      await page.getByTestId('p2p-tab-sell').click();
      await expect(count).toHaveText('1 / 1 ads');
      await expect(page.getByTestId('p2p-order-0-side')).toContainText('Buy');
      await page.getByTestId('p2p-tab-search').click();
      await search.fill('alice');
      await expect(count).toHaveText('1 / 3 ads');
      await page.getByTestId('p2p-book-clear').click();
      await page.getByTestId('p2p-order-0').scrollIntoViewIfNeeded();
      const bounds = await search.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`p2p-search-${width}.png`) });
    });
  }

  test('flags an unfunded ad and disables its buy action', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    const unfunded: P2pOrder = {
      orderId: 'unfunded-sell', type: 'limit_sell', sellerDid: 'did:pq:mallory',
      giveToken: 'USDT', giveAmount: '100', remainingGive: '100', giveChain: 'L0',
      wantCurrency: 'CNY', wantAmount: '700', wantRail: 'wechat', wantRails: ['wechat'],
      minOrder: '0', maxOrder: '700',
      validUntil: Math.floor(Date.now() / 1000) + 3600, status: 'ACTIVE', createdAt: 1,
      funds: { checked: true, sufficient: false },
    };
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [unfunded] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    // Folded ad: open it to see why it cannot be taken.
    await page.getByTestId('p2p-order-0-toggle').click();
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('Advertised: 100 USDT');
    await expect(page.getByTestId('p2p-order-0-funds')).toHaveText('No funds at advertised address');
    await expect(page.getByTestId('p2p-buy-confirm')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('p2p-buy-fill')).toHaveValue('100');
  });

  test('shows each payment method its own saved account', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({
      json: { rails: ['wechat', 'alipay', 'bank', 'paypal'] },
    }));
    await page.route('**/profiles/mine', (route) => route.fulfill({
      json: { profiles: [
        { sellerDid: 'did:pq:self', method: 'wechat', accountName: 'Zhang San', account: 'wxid_1', updatedAt: 1 },
        { sellerDid: 'did:pq:self', method: 'alipay', accountName: 'Li Si', account: 'ali@example.com', updatedAt: 1 },
      ] },
    }));
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();
    // The form opens on WeChat's saved details.
    await expect(page.getByTestId('p2p-profile-name')).toHaveValue('Zhang San');
    await expect(page.getByTestId('p2p-profile-account')).toHaveValue('wxid_1');
    // Each rail shows its own account, not the previous rail's.
    await page.getByTestId('p2p-profile-method-alipay').click();
    await expect(page.getByTestId('p2p-profile-name')).toHaveValue('Li Si');
    await expect(page.getByTestId('p2p-profile-account')).toHaveValue('ali@example.com');
    // No saved bank details: the previous rail's values must be cleared, never
    // carried into a bank profile save.
    await page.getByTestId('p2p-profile-method-bank').click();
    await expect(page.getByTestId('p2p-profile-name')).toHaveValue('');
    await expect(page.getByTestId('p2p-profile-account')).toHaveValue('');
    await expect(page.getByTestId('p2p-profile-bank')).toHaveValue('');
    // PayPal is offered when the engine serves it.
    await expect(page.getByTestId('p2p-profile-method-paypal')).toBeVisible();
  });

  test('attaches a WeChat QR image to the profile and keeps it off PayPal', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({
      json: { rails: ['wechat', 'alipay', 'bank', 'paypal'] },
    }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    let posted: Record<string, unknown> | null = null;
    await page.route('**/profiles', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posted = JSON.parse(route.request().postData() || '{}');
      return route.fulfill({ json: { ok: true, method: posted.method } });
    });
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();
    await expect(page.getByTestId('p2p-profile-qr')).toBeVisible();

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
      'base64',
    );
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByTestId('p2p-profile-qr-pick').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: 'wechat-qr.png', mimeType: 'image/png', buffer: png });
    await expect(page.getByTestId('p2p-profile-qr-preview')).toBeVisible();
    await page.getByTestId('p2p-profile-name').fill('Self');
    await page.getByTestId('p2p-profile-account').fill('wxid_self');
    await page.getByTestId('p2p-profile-save').click();
    await expect(page.getByTestId('p2p-notice')).toContainText('Profile saved');
    expect(posted?.method).toBe('wechat');
    expect(String(posted?.qr)).toMatch(/^data:image\/png;base64,/);

    // PayPal does not offer the QR uploader, and a later WeChat profile save
    // can remove the image by clearing the preview before saving.
    await page.getByTestId('p2p-profile-method-paypal').click();
    await expect(page.getByTestId('p2p-profile-qr')).toHaveCount(0);
    await page.getByTestId('p2p-profile-method-wechat').click();
    const chooser2Promise = page.waitForEvent('filechooser');
    await page.getByTestId('p2p-profile-qr-pick').click();
    const chooser2 = await chooser2Promise;
    await chooser2.setFiles({ name: 'wechat-qr.png', mimeType: 'image/png', buffer: png });
    await expect(page.getByTestId('p2p-profile-qr-preview')).toBeVisible();
    await page.getByTestId('p2p-profile-qr-remove').click();
    await expect(page.getByTestId('p2p-profile-qr-preview')).toHaveCount(0);
  });

  test('a late profile response cannot fill a different wallet', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat'] } }));
    let releaseA!: () => void;
    const heldA = new Promise<void>((resolve) => { releaseA = resolve; });
    let calls = 0;
    await page.route('**/profiles/mine', async (route) => {
      const did = route.request().postDataJSON().did as string;
      if (calls++ === 0) {
        await heldA;
        return route.fulfill({ json: { profiles: [{
          sellerDid: did, method: 'wechat', accountName: 'Wallet A', account: 'wxid_a', updatedAt: 1,
        }] } });
      }
      return route.fulfill({ json: { profiles: [{
        sellerDid: did, method: 'wechat', accountName: 'Wallet B', account: 'wxid_b', updatedAt: 2,
      }] } });
    });

    await createWallet(page, 'P2pWalletAPassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();
    // A's collection request is held across the wallet switch.
    await expect.poll(() => calls).toBe(1);

    // Lock A (an encrypted wallet locks on background), then import the plain
    // fixture as wallet B on the Keys screen (no reload: the held A request must
    // still be able to land afterwards).
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByTestId('p2p-need-unlock')).toBeVisible({ timeout: 10000 });
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await clickTab(page, 'Keys');
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 10000 });
    await page.getByText('Import Old Wallet (.wallet)').filter({ visible: true }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles(
      path.resolve(__dirname, '../../../packages/bigt-ai-ts/test/oldwallet/cui.wallet'),
    );
    await expect(page.getByText('Wallet Saved Successfully!').first()).toBeAttached({ timeout: 20000 });
    const done = page.getByText('Done').first();
    if (await done.isVisible().catch(() => false)) await done.click();

    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').filter({ visible: true }).click();
    const profileName = page.getByTestId('p2p-profile-name').filter({ visible: true });
    const profileAccount = page.getByTestId('p2p-profile-account').filter({ visible: true });
    await expect(profileName).toHaveValue('Wallet B', { timeout: 10000 });
    await expect(profileAccount).toHaveValue('wxid_b');

    // The discarded response for A must not overwrite B's collection form.
    releaseA();
    await expect(profileName).toHaveValue('Wallet B');
    await expect(profileAccount).toHaveValue('wxid_b');
  });

  test('a newly listed buy bid appears in the Sell book', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    let posted = false;
    const bid: P2pOrder = {
      orderId: 'ord-0123456789abcdef', type: 'limit_buy', sellerDid: 'did:pq:poster',
      giveToken: 'USDT', giveAmount: '7', remainingGive: '7', giveChain: 'L0',
      wantCurrency: 'CNY', wantAmount: '49', wantRail: 'wechat', wantRails: ['wechat'],
      minOrder: '0', maxOrder: '49',
      validUntil: Math.floor(Date.now() / 1000) + 86400, status: 'ACTIVE', createdAt: 1,
    };
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: posted ? [bid] : [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat'] } }));
    // Listing a sell/buy ad requires the channel details (e.g. WeChat).
    await page.route('**/profiles/mine', (route) => route.fulfill({
      json: { profiles: [{
        sellerDid: 'did:pq:self', method: 'wechat', accountName: 'Self',
        account: 'self-wechat', updatedAt: 1,
      }] },
    }));
    await page.route('**/orders', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = JSON.parse(route.request().postData() || '{}');
      expect(body.type).toBe('limit_buy');
      posted = true;
      return route.fulfill({ status: 201, json: { orderId: bid.orderId, status: 'ACTIVE', txid: null } });
    });
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    // Listing an ad lives on My swaps (the books are read-only).
    await page.getByTestId('p2p-tab-mine').click();
    await page.getByTestId('p2p-side-buy').click();
    await page.getByTestId('p2p-give-amount').fill('7');
    await page.getByTestId('p2p-want-amount').fill('7');
    await page.getByTestId('p2p-create-recv').fill('1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7');
    await page.getByTestId('p2p-create').click();
    await expect(page.getByTestId('p2p-notice')).toContainText('Order listed');
    await expect(page.getByTestId('p2p-order-0')).toBeVisible();
    await expect(page.getByTestId('p2p-order-0-side')).toContainText('Buy');
  });

  test('lists a CNY PayPal + WeChat buy bid and defaults PayPal-only to USD', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    let postedBody: Record<string, unknown> | null = null;
    const bid: P2pOrder = {
      orderId: 'ord-0123456789abcdee', type: 'limit_buy', sellerDid: 'did:pq:poster',
      giveToken: 'USDT', giveAmount: '7', remainingGive: '7', giveChain: 'L0',
      wantCurrency: 'CNY', wantAmount: '49', wantRail: 'paypal', wantRails: ['paypal', 'wechat'],
      minOrder: '0', maxOrder: '49',
      validUntil: Math.floor(Date.now() / 1000) + 86400, status: 'ACTIVE', createdAt: 1,
    };
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: postedBody ? [bid] : [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank', 'paypal'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    await page.route('**/orders', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = JSON.parse(route.request().postData() || '{}');
      postedBody = body;
      return route.fulfill({ status: 201, json: { orderId: bid.orderId, status: 'ACTIVE', txid: null } });
    });
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();
    await page.getByTestId('p2p-side-buy').click();
    await page.getByTestId('p2p-give-amount').fill('7');
    await page.getByTestId('p2p-want-amount').fill('7');
    // Adding PayPal keeps WeChat and the CNY quote.
    await page.getByTestId('p2p-rail-paypal').click();
    await expect(page.getByTestId('p2p-want-currency')).toHaveValue('CNY');
    // PayPal alone defaults to USD; adding WeChat back switches to CNY again.
    await page.getByTestId('p2p-rail-wechat').click();
    await expect(page.getByTestId('p2p-want-currency')).toHaveValue('USD');
    await page.getByTestId('p2p-rail-wechat').click();
    await expect(page.getByTestId('p2p-want-currency')).toHaveValue('CNY');
    await page.getByTestId('p2p-create-recv').fill('1FvyAqqELFiQyaEWdhFbWF8MZapKPZS8J7');
    await page.getByTestId('p2p-create').click();
    await expect(page.getByTestId('p2p-notice')).toContainText('Order listed');
    expect(postedBody).not.toBeNull();
    expect(postedBody?.type).toBe('limit_buy');
    expect(postedBody?.wantRail).toBe('paypal');
    expect(postedBody?.wantRails).toEqual(['paypal', 'wechat']);
    expect(postedBody?.wantCurrency).toBe('CNY');
    await expect(page.getByTestId('p2p-order-0')).toBeVisible();
    await page.getByTestId('p2p-order-0-toggle').click();
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('PayPal');
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('WeChat');
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('CNY');
  });

  test('takes a CNY PayPal + WeChat ad on the chosen PayPal rail', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    const ad: P2pOrder = {
      orderId: 'ord-0123456789abcdep', type: 'limit_sell', sellerDid: 'did:pq:seller',
      giveToken: 'USDT', giveAmount: '10', remainingGive: '10', giveChain: 'L0',
      wantCurrency: 'CNY', wantAmount: '70', wantRail: 'wechat', wantRails: ['wechat', 'paypal'],
      minOrder: '0', maxOrder: '70',
      validUntil: Math.floor(Date.now() / 1000) + 3600, status: 'ACTIVE', createdAt: 1,
      funds: { checked: true, sufficient: true },
    };
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [ad] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank', 'paypal'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    await page.route('**/orders/ord-0123456789abcdep/match', (route) => route.fulfill({
      json: { swapId: 'swap-cny-paypal', status: 'MATCHED', escrowAddress: 'fixture-escrow' },
    }));
    await page.route('**/swaps/mine', (route) => route.fulfill({ json: { swaps: [] } }));
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-order-0-toggle').click();
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('PayPal');
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('WeChat');
    await expect(page.getByTestId('p2p-fill-feedback')).toHaveText('10 USDT for 70 CNY');
    await page.getByTestId('p2p-buy-rail-paypal').click();
    const matchRequest = page.waitForRequest((r) => r.url().includes('/orders/ord-0123456789abcdep/match'));
    await page.getByTestId('p2p-buy-confirm').click();
    const payload = (await matchRequest).postDataJSON();
    expect(payload.fillAmount).toBe('10');
    expect(payload.rail).toBe('paypal');
    await expect(page.getByTestId('p2p-notice')).toContainText('swap-cny-paypal');
  });

  test('takes a PayPal sell ad with the paypal rail and USD total', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    const ad: P2pOrder = {
      orderId: 'ord-0123456789abcdef', type: 'limit_sell', sellerDid: 'did:pq:seller',
      giveToken: 'USDT', giveAmount: '10', remainingGive: '10', giveChain: 'L0',
      wantCurrency: 'USD', wantAmount: '10', wantRail: 'paypal', wantRails: ['paypal'],
      minOrder: '0', maxOrder: '10',
      validUntil: Math.floor(Date.now() / 1000) + 3600, status: 'ACTIVE', createdAt: 1,
      funds: { checked: true, sufficient: true },
    };
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [ad] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank', 'paypal'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    await page.route('**/orders/ord-0123456789abcdef/match', (route) => route.fulfill({
      json: { swapId: 'swap-paypal', status: 'MATCHED', escrowAddress: 'fixture-escrow' },
    }));
    await page.route('**/swaps/mine', (route) => route.fulfill({ json: { swaps: [] } }));
    await createWallet(page, 'P2pFixturePassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-order-0-toggle').click();
    await expect(page.getByTestId('p2p-order-0-limit')).toContainText('PayPal');
    await expect(page.getByTestId('p2p-fill-feedback')).toHaveText('10 USDT for 10 USD');
    const matchRequest = page.waitForRequest((r) => r.url().includes('/orders/ord-0123456789abcdef/match'));
    await page.getByTestId('p2p-buy-confirm').click();
    const payload = (await matchRequest).postDataJSON();
    expect(payload.fillAmount).toBe('10');
    expect(payload.rail).toBe('paypal');
    await expect(page.getByTestId('p2p-notice')).toContainText('swap-paypal');
  });

  test('offers phone verification only to buyers on a readable rail after a delay or dispute', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    const now = Date.now();
    const paidLongAgo = now - 31 * 60 * 1000;
    const swapFor = (did: string, swapId: string, wantRail: string, role: 'seller' | 'buyer', extra: Record<string, unknown> = {}) => ({
      swapId, seq: 3, status: 'PAYMENT_CLAIMED', eventType: 'payment_proof', wantRail, wantCurrency: 'CNY',
      giveToken: 'USDT', giveAmount: '10', wantAmount: '70',
      sellerDid: role === 'seller' ? did : 'did:pq:other', buyerDid: role === 'buyer' ? did : 'did:pq:other', at: 1,
      paidAt: paidLongAgo, ...extra,
    });
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank', 'paypal'] } }));
    await page.route('**/swaps/mine', (route) => {
      const did = route.request().postDataJSON().did as string;
      route.fulfill({ json: { swaps: [
        swapFor(did, 'swap-0-wechat-seller', 'wechat', 'seller'),
        swapFor(did, 'swap-1-wechat-buyer', 'wechat', 'buyer'),
        swapFor(did, 'swap-2-alipay-buyer', 'alipay', 'buyer'),
        swapFor(did, 'swap-3-bank-dispute', 'bank', 'buyer', { dispute: 'OPEN', paidAt: now }),
        swapFor(did, 'swap-4-paypal-buyer', 'paypal', 'buyer'),
        swapFor(did, 'swap-5-alipay-recent', 'alipay', 'buyer', { paidAt: now }),
      ] } });
    });
    await page.route('**/pairings/mine', (route) => route.fulfill({ json: { pairings: [{
      pairingId: 'pr-fixture', endpoint: 'https://phone.example', deviceId: 'phone', swapId: null,
      issuedAt: 1, expiresAt: Date.now() + 86_400_000, revoked: false, tokenSet: true,
    }] } }));
    const reads: Record<string, unknown>[] = [];
    await page.route('**/device-read', (route) => {
      reads.push(route.request().postDataJSON());
      route.fulfill({ json: {
        swapId: 'x', side: 'buyer', verdict: { side: 'buyer', observed: 'sent', evidenceKind: 'device_read' },
        check: { ok: true }, entry: { amount: '70.00' },
      } });
    });
    await createWallet(page, 'P2pVerifyPassword123');
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();

    // No action for a seller, a WeChat buyer (no payer-side read), PayPal, or
    // a buyer whose seller is not late yet.
    for (const i of [0, 1, 4, 5]) {
      await expect(page.getByTestId(`p2p-swap-${i}-verify`)).toHaveCount(0);
    }

    // Alipay buyer, 31 minutes after claiming payment → screen read.
    await page.getByTestId('p2p-swap-2-verify').click();
    await expect(page.getByTestId('p2p-verify-mode-hint')).toContainText('transaction detail');
    await page.getByTestId('p2p-verify-read').click();
    await expect(page.getByTestId('p2p-verify-result')).toBeVisible();
    expect(reads.at(-1)?.via).toBe('screen');
    await page.getByTestId('p2p-verify-close').click();

    // Bank buyer with an open dispute → offered immediately, same screen read.
    await page.getByTestId('p2p-swap-3-verify').click();
    await expect(page.getByTestId('p2p-verify-mode-hint')).toContainText('transaction detail');
    await page.getByTestId('p2p-verify-read').click();
    await expect(page.getByTestId('p2p-verify-result')).toBeVisible();
    expect(reads).toHaveLength(2);
  });

  test('revalidates payment instructions after a suspension (plain wallet)', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    await page.route('**/swaps/mine', (route) => {
      const did = route.request().postDataJSON().did as string;
      route.fulfill({ json: { swaps: [{
        swapId: 'swap-0-pending', seq: 2, status: 'PAYMENT_PENDING', eventType: 'instructions',
        wantRail: 'wechat', wantCurrency: 'CNY', giveToken: 'BIG', giveAmount: '100',
        wantAmount: '700', sellerDid: 'did:pq:seller', buyerDid: did, at: 1,
        remark: 'a1b2c3d4e5f6', payWindowSec: 900,
      }] } });
    });
    const nowSec = () => Math.floor(Date.now() / 1000);
    const reply = (account: string) => ({ json: {
      method: 'wechat', rail: 'wechat', accountName: 'Zhang San', account,
      amount: '700', currency: 'CNY', remark: 'a1b2c3d4e5f6',
      payBy: nowSec() + 900, serverNow: nowSec(), serverNowMs: Date.now(),
    } });
    // call 0: held across the suspension, then fails late
    // call 1: a retry started while call 0 is still held — succeeds
    // call 2: the silent resume revalidation, held while the panel is checked
    const plan = [
      { hold: true, fail: true, account: 'wxid_stale' },
      { hold: false, fail: false, account: 'wxid_new' },
      { hold: true, fail: false, account: 'wxid_new' },
      { hold: true, fail: true, account: 'wxid_new' },
    ];
    const release: Array<() => void> = [];
    const gates = plan.map(() => new Promise<void>((resolve) => release.push(resolve)));
    let calls = 0;
    await page.route('**/payment-instructions', async (route) => {
      const i = Math.min(calls++, plan.length - 1);
      const step = plan[i];
      if (step.hold) await gates[i];
      if (step.fail) return route.fulfill({ status: 500, json: { error: 'engine unavailable' } });
      return route.fulfill(reply(step.account));
    });

    // A plain (unencrypted) wallet is not locked on background, so the mounted
    // card can be observed across the suspension.
    await importPlainOldWallet(page);
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();

    const fetchButton = page.getByTestId('p2p-swap-0-instructions');
    const panel = page.getByTestId('p2p-swap-0-instructions-panel');
    const setVisibility = async (state: 'hidden' | 'visible') => {
      await page.evaluate((value) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    };
    const nextRead = () => page.waitForRequest((r) => r.url().includes('/payment-instructions'));

    // 1. Suspending starts no read, and the in-flight one must not disable the
    //    signed actions ("I have paid" may be all the buyer has left).
    const held = nextRead();
    await fetchButton.click();
    await held;
    await setVisibility('hidden');
    await expect.poll(() => calls, { timeout: 500 }).toBe(1);
    await expect(page.getByTestId('p2p-swap-0-proof')).toBeEnabled();
    await setVisibility('visible');
    // No cached copy → resume has nothing to revalidate.
    await expect.poll(() => calls, { timeout: 500 }).toBe(1);

    // 2. Retry works while the discarded read is still held. When that read
    //    finally fails, its error must not be painted over the valid panel.
    await Promise.all([nextRead(), fetchButton.click()]);
    await expect(panel).toContainText('wxid_new');
    const lateFailure = page.waitForResponse(
      (r) => r.url().includes('/payment-instructions') && r.status() === 500,
    );
    release[0]();
    await lateFailure;
    await expect(panel).toContainText('wxid_new');

    // 3. On foreground the stale copy is revalidated exactly once, is hidden
    //    meanwhile, and signed actions stay usable.
    await setVisibility('hidden');
    await expect(page.getByTestId('p2p-swap-0-instructions-invalid')).toBeVisible();
    expect(calls).toBe(2);
    const silentRead = nextRead();
    await setVisibility('visible');
    await silentRead;
    // The request event can precede the route handler that counts it.
    await expect.poll(() => calls, { timeout: 1000 }).toBe(3);
    await expect(panel).not.toContainText('wxid_new');
    await expect(page.getByTestId('p2p-swap-0-proof')).toBeEnabled();
    release[2]();
    await expect(panel).toContainText('wxid_new');
    await expect(page.getByTestId('p2p-swap-0-instructions-invalid')).toHaveCount(0);
    // The discarded read's late failure never surfaced a notice.
    await expect(page.getByTestId('p2p-notice')).toHaveCount(0);

    // 4. A manual Retry that joins an in-flight silent read shares one request;
    //    when that read fails, the explicit tap still reports exactly one error.
    await setVisibility('hidden');
    await expect(page.getByTestId('p2p-swap-0-instructions-invalid')).toBeVisible();
    const joinedRead = nextRead();
    await setVisibility('visible');
    await joinedRead;
    await expect.poll(() => calls, { timeout: 1000 }).toBe(4);
    await page.getByTestId('p2p-swap-0-instructions-retry').click();
    // Deduped onto the silent read: no second request while it is in flight.
    await expect.poll(() => calls, { timeout: 300 }).toBe(4);
    release[3]();
    await expect(page.getByTestId('p2p-notice')).toContainText('engine unavailable');
    await expect(panel).not.toContainText('wxid_new');
    expect(calls).toBe(4);
  });

  test('revalidates a stale instruction copy after unlocking a suspended wallet', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    await page.route('**/swaps/mine', (route) => {
      const did = route.request().postDataJSON().did as string;
      route.fulfill({ json: { swaps: [{
        swapId: 'swap-0-pending', seq: 2, status: 'PAYMENT_PENDING', eventType: 'instructions',
        wantRail: 'wechat', wantCurrency: 'CNY', giveToken: 'BIG', giveAmount: '100',
        wantAmount: '700', sellerDid: 'did:pq:seller', buyerDid: did, at: 1,
        remark: 'a1b2c3d4e5f6', payWindowSec: 900,
      }] } });
    });
    const nowSec = () => Math.floor(Date.now() / 1000);
    let calls = 0;
    await page.route('**/payment-instructions', (route) => {
      calls++;
      route.fulfill({ json: {
        method: 'wechat', rail: 'wechat', accountName: 'Zhang San', account: 'wxid_fixture',
        amount: '700', currency: 'CNY', remark: 'a1b2c3d4e5f6',
        payBy: nowSec() + 900, serverNow: nowSec(), serverNowMs: Date.now(),
      } });
    });

    const password = 'P2pUnlockPassword123';
    await createWallet(page, password);
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();
    const fetchButton = page.getByTestId('p2p-swap-0-instructions');
    await Promise.all([
      page.waitForRequest((r) => r.url().includes('/payment-instructions')),
      fetchButton.click(),
    ]);
    const panel = page.getByTestId('p2p-swap-0-instructions-panel');
    await expect(panel).toContainText('wxid_fixture');
    expect(calls).toBe(1);

    // An encrypted wallet locks on background, so the card is gone on resume:
    // the revalidation must happen when it remounts after the unlock — and the
    // suspension itself must not start a background read.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByTestId('p2p-need-unlock')).toBeVisible({ timeout: 10000 });
    expect(calls).toBe(1);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const revalidation = page.waitForRequest((r) => r.url().includes('/payment-instructions'));
    await page.getByTestId('wallet-password-input').fill(password);
    await page.getByTestId('unlock-wallet-button').click();
    await revalidation;
    await expect(panel).toContainText('wxid_fixture', { timeout: 10000 });
    expect(calls).toBe(2);
  });

  test('a superseded swap poll still advances a dispute', async ({ page }) => {
    test.skip(!process.env.E2E_P2P_ENGINE_URL, 'requires a P2P-enabled web build');
    await page.route('**/public/orders?*', (route) => route.fulfill({ json: { orders: [] } }));
    await page.route('**/capabilities', (route) => route.fulfill({ json: { rails: ['wechat', 'alipay', 'bank'] } }));
    await page.route('**/profiles/mine', (route) => route.fulfill({ json: { profiles: [] } }));
    const swap = (seq: number, extra: Record<string, unknown> = {}) => ({
      swapId: 'swap-0-pending', seq, status: 'PAYMENT_PENDING', eventType: 'instructions',
      wantRail: 'wechat', wantCurrency: 'CNY', giveToken: 'BIG', giveAmount: '100',
      wantAmount: '700', sellerDid: 'did:pq:seller', at: 1,
      remark: 'a1b2c3d4e5f6', payWindowSec: 900, ...extra,
    });
    let mode: 'normal' | 'race' = 'normal';
    let raceCalls = 0;
    let releaseHeld: (() => void) | null = null;
    await page.route('**/swaps/mine', async (route) => {
      const did = route.request().postDataJSON().did as string;
      if (mode === 'normal')
        return route.fulfill({ json: { swaps: [{ ...swap(3), buyerDid: did }] } });
      raceCalls++;
      if (!releaseHeld) {
        await new Promise<void>((resolve) => { releaseHeld = resolve; });
        return route.fulfill({ json: { swaps: [{ ...swap(4, { dispute: 'OPEN' }), buyerDid: did }] } });
      }
      return route.fulfill({ status: 500, json: { error: 'engine unavailable' } });
    });
    const nowSec = () => Math.floor(Date.now() / 1000);
    await page.route('**/payment-instructions', (route) => route.fulfill({ json: {
      method: 'wechat', rail: 'wechat', accountName: 'Zhang San', account: 'wxid_fixture',
      amount: '700', currency: 'CNY', remark: 'a1b2c3d4e5f6',
      payBy: nowSec() + 900, serverNow: nowSec(), serverNowMs: Date.now(),
    } }));

    await importPlainOldWallet(page);
    await clickTab(page, 'P2P');
    await page.getByTestId('p2p-tab-mine').click();
    const panel = page.getByTestId('p2p-swap-0-instructions-panel');
    await page.getByTestId('p2p-swap-0-instructions').click();
    await expect(panel).toContainText('wxid_fixture');

    // The next poll reports a dispute but is held; a later poll fails and
    // supersedes it. The dispute must still land — a late start of a newer
    // request must not discard a successful older one.
    mode = 'race';
    await page.getByTestId('p2p-refresh').click();
    await expect.poll(() => raceCalls).toBe(1);
    const failing = page.waitForResponse(
      (r) => r.url().includes('/swaps/mine') && r.status() === 500,
    );
    await page.getByTestId('p2p-refresh').click();
    await failing;
    expect(raceCalls).toBe(2);
    releaseHeld!();
    await expect(page.getByTestId('p2p-swap-0-instructions-paused')).toBeVisible({ timeout: 10000 });
    await expect(panel).not.toContainText('wxid_fixture');
  });

  test('navigates from the sidebar and mounts the P2P screen', async ({ page }) => {
    await waitForApp(page);
    await clickTab(page, 'P2P');
    // Configured build + no wallet -> the key-protected screen shows the unlock
    // block; a build without an engine shows the notice; an unlocked wallet
    // shows the tabs.
    const mounted = page
      .locator('[data-testid="p2p-not-configured"], [data-testid="p2p-tab-open"], [data-testid="p2p-need-unlock"]')
      .first();
    await expect(mounted).toBeAttached({ timeout: 10000 });
  });

  test('shows the not-configured notice when no engine is baked in', async ({ page }) => {
    await waitForApp(page);
    await clickTab(page, 'P2P');
    const tab = await getElement(page, 'p2p-tab-open');
    // The default e2e web build has no engine URL: assert the deterministic
    // edge state. With an engine baked in the page is either locked (no wallet
    // in this fresh context) or shows the tabs.
    if ((await tab.count()) > 0) {
      await expect(tab).toBeAttached();
      await expect(await getElement(page, 'p2p-book-count')).toBeAttached({ timeout: 10000 });
    } else if ((await (await getElement(page, 'p2p-need-unlock')).count()) > 0) {
      await expect(await getElement(page, 'p2p-need-unlock')).toBeAttached();
    } else {
      await expect(await getElement(page, 'p2p-not-configured')).toBeAttached({ timeout: 10000 });
    }
  });
});
