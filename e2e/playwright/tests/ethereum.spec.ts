import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import { startEthRpcMock } from '../../eth-rpc-mock.mjs';

/**
 * Ethereum deposit / withdraw (docs/ethereum.md).
 *
 * A plain EC wallet (the well-known key `0x4c08…`, whose Bigt-Ai mainnet
 * address is `1FB3WS…`) and a local JSON-RPC mock drive every flow, so no
 * chain, provider or funds are involved. The mock captures the broadcast raw
 * transactions; the specs assert they are well-formed type-2 payloads signed
 * by the wallet's Ethereum address.
 */

interface DecodedTx {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value: bigint;
  data: string;
}

type Mock = {
  url: string;
  sent: Array<{ raw: string; hash: string; decoded: DecodedTx }>;
  depositQueries: { account: string; assetId: string };
  redeemRequests: Array<Record<string, unknown>>;
  control: {
    estimateRevert: boolean;
    balanceError: boolean;
    holdReceipts: boolean;
    receiptStatus: 'success' | 'failed';
    nativeBalance: bigint;
    chainId: number;
    headBlock: number;
    depositAddressFailures: number;
    depositAddressStatus: number;
    indexFailures: number;
    bridgeDeposits: Array<{ hash: string; amount: string; status: string }>;
  };
  confirmAll: () => void;
  close: () => Promise<void>;
};

const startMock = startEthRpcMock as unknown as (port?: number) => Promise<Mock>;

const EC_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const EC_PUB = '024e3b81af9c2234cad09d679ce6035ed1392347ce64ce405f5dcd36228a25de6e';
const BTC_ADDRESS = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';
const ETH_ADDRESS = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23';
const RECIPIENT = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';
const USDT_CONTRACT = 'dac17f958d2ee523a2206206994597c13d831ec7';
const CUSTOM_TOKEN = '0x1111111111111111111111111111111111111111';
const DEPOSIT_TARGET = '0x2222222222222222222222222222222222222222';

let mock: Mock;

test.beforeEach(async () => {
  mock = await startMock(0);
});

test.afterEach(async () => {
  await mock.close();
});

/** Plain EC wallet (unlocked on boot) + an explicit RPC endpoint. */
async function injectEcWallet(page: Page, rpcUrl = mock.url) {
  await page.addInitScript(
    ([key, pub, address, rpc]) => {
      const wallet = {
        keys: [{ address, pubkey: pub, privateKey: key, keyType: 'EC', network: 'Main' }],
      };
      localStorage.setItem('device.walletEncryptedContent', JSON.stringify(wallet));
      localStorage.setItem('device.walletAddress', address);
      localStorage.setItem(
        'eth.settings',
        // Production shape: the index base already ends in `/api/v2`.
        JSON.stringify({ network: 'mainnet', rpcUrl: rpc, indexUrl: `${rpc}/api/v2` })
      );
    },
    [EC_KEY, EC_PUB, BTC_ADDRESS, rpcUrl] as const
  );
}

/**
 * The wallet save flow offers a file download on the web. `showSaveFilePicker`
 * is desktop-only and cancels in headless Chromium, which aborts the save
 * ("Save cancelled"); removing it lets the anchor-download fallback run.
 */
async function disableFilePicker(page: Page) {
  await page.addInitScript(() => {
    try {
      delete (globalThis as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    } catch {
      /* ignore */
    }
  });
}

/**
 * Open the navigation drawer. On Home the trigger is the sidebar button; on a
 * pushed screen (Ethereum / Deposit / Withdraw) it is the bottom-bar "Menu".
 */
async function openNavigation(page: Page) {
  const trigger = page.getByRole('button', { name: /^(Open navigation menu|Menu)$/ });
  await trigger.first().click();
}

/** Open the drawer and go to the Ethereum screen (client-side navigation). */
async function gotoEthereum(page: Page) {
  await openNavigation(page);
  const item = page.getByTestId('sidebar').getByRole('button', { name: 'Ethereum', exact: true });
  await expect(item).toBeVisible({ timeout: 10000 });
  await item.click();
  await expect(page.getByTestId('eth-screen')).toBeAttached({ timeout: 15000 });
}

/** Open the drawer and go to Deposit (client-side navigation). */
async function gotoDeposit(page: Page) {
  await openNavigation(page);
  const item = page.getByTestId('sidebar').getByRole('button', { name: 'Deposit', exact: true });
  await expect(item).toBeVisible({ timeout: 10000 });
  await item.click();
  await expect(page.getByTestId('deposit-screen')).toBeAttached({ timeout: 15000 });
}

/** Open the drawer and go to Withdraw (client-side navigation). */
async function gotoWithdraw(page: Page) {
  await openNavigation(page);
  const item = page.getByTestId('sidebar').getByRole('button', { name: 'Withdraw', exact: true });
  await expect(item).toBeVisible({ timeout: 10000 });
  await item.click();
  await expect(page.getByTestId('withdraw-screen')).toBeAttached({ timeout: 15000 });
}

/** Open the drawer and go to Keys (client-side navigation). */
async function gotoKeys(page: Page) {
  await page.getByRole('button', { name: 'Open navigation menu' }).click();
  const item = page.getByTestId('sidebar').getByRole('button', { name: 'Keys', exact: true });
  await expect(item).toBeVisible({ timeout: 10000 });
  await item.click();
  await expect(page.getByText('Manage Keys').first()).toBeAttached({ timeout: 10000 });
}

test.describe('Ethereum deposit / withdraw', () => {
  test('shows balances and history, and opens the deposit/withdraw pages with the asset preselected', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);

    await expect(page.getByTestId('eth-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });
    await expect(page.getByTestId('eth-asset-ETH')).toContainText('1');
    await expect(page.getByTestId('eth-asset-USDT')).toContainText('2.5');

    // Deposit history: native transfer from the address index + the ERC-20 log.
    await expect(page.getByTestId('eth-deposits')).toContainText('+1 USDT', { timeout: 20000 });
    await expect(page.getByTestId('eth-deposits')).toContainText('+0.5 ETH', { timeout: 20000 });
    await expect(page.getByTestId('eth-deposit-row')).toHaveCount(2);
    // The mock also emits a Transfer from an unknown contract that calls
    // itself USDT; it must not appear as a deposit.
    await expect(page.getByTestId('eth-deposits')).not.toContainText('+1000 USDT');

    // The overview's Deposit button opens /deposit for that asset (native ETH:
    // direct receive, no issuer).
    await page.getByTestId('eth-deposit-ETH').click();
    await expect(page.getByTestId('deposit-screen')).toBeAttached({ timeout: 15000 });
    await expect(page.getByTestId('deposit-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });
    expect(await page.locator('[data-testid="deposit-address-card"] svg').count()).toBeGreaterThan(0);
    await page.goBack();

    // Withdraw opens /withdraw with the asset preselected; sign an ERC-20 send.
    await expect(page.getByTestId('eth-screen')).toBeAttached({ timeout: 15000 });
    await page.getByTestId('eth-withdraw-USDT').click();
    await expect(page.getByTestId('withdraw-form')).toBeAttached({ timeout: 15000 });
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('1.5');
    await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-notice')).toContainText('Transaction sent', { timeout: 20000 });

    expect(mock.sent).toHaveLength(1);
    const raw = mock.sent[0].raw.toLowerCase();
    expect(raw.startsWith('0x02')).toBe(true);
    expect(raw).toContain(USDT_CONTRACT);
    expect(raw).toContain('a9059cbb');
  });

  test('refreshes the overview when the network changes in Settings', async ({ page }) => {
    page.on('dialog', (d) => d.accept().catch(() => {}));
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-network-link')).toContainText('Ethereum', { timeout: 15000 });

    // The RPC then serves Sepolia, matching the new selection.
    mock.control.chainId = 11155111;
    await page.getByTestId('eth-network-link').click();
    await expect(page.getByTestId('settings-screen')).toBeAttached({ timeout: 15000 });
    await page.getByTestId('eth-network-sepolia').click();
    await page.getByTestId('eth-rpc-save').click();

    // Returning from Settings re-reads the network on focus; without that the
    // overview kept showing the previous chain and balances.
    await page.goBack();
    await expect(page.getByTestId('eth-screen')).toBeAttached({ timeout: 15000 });
    await expect(page.getByTestId('eth-network-link')).toContainText('Sepolia', { timeout: 15000 });
  });

  test('keeps the last good deposits and offers Retry when the index fails', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-deposit-row')).toHaveCount(2, { timeout: 20000 });
    await expect(page.getByTestId('eth-deposits')).toContainText('+0.5 ETH');

    // The address index (native source) starts failing. Settings does not read
    // it, so the one programmed failure is spent by the overview's rescan.
    mock.control.indexFailures = 1;
    await page.getByTestId('eth-network-link').click();
    await expect(page.getByTestId('settings-screen')).toBeAttached({ timeout: 15000 });
    await page.goBack();
    await expect(page.getByTestId('eth-screen')).toBeAttached({ timeout: 15000 });

    // The real reason is shown (not just the generic "incomplete" line) and the
    // native row already on screen survives the partial scan.
    await expect(page.getByTestId('eth-deposits-error')).toContainText('Ethereum index HTTP 500', { timeout: 20000 });
    await expect(page.getByTestId('eth-deposits')).toContainText('+0.5 ETH');
    await expect(page.getByTestId('eth-deposits-incomplete')).toHaveCount(0);

    await page.getByTestId('eth-deposits-retry').click();
    await expect(page.getByTestId('eth-deposits-error')).toHaveCount(0, { timeout: 20000 });
    await expect(page.getByTestId('eth-deposit-row')).toHaveCount(2);
  });

  test('signs a native ETH withdrawal with the amount in value', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });

    await page.getByTestId('eth-withdraw-ETH').click();
    await expect(page.getByTestId('withdraw-form')).toBeAttached({ timeout: 15000 });
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('0.01');
    await expect(page.getByTestId('withdraw-fee')).toContainText('Total debit', { timeout: 15000 });
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-notice')).toContainText('Transaction sent', { timeout: 20000 });

    expect(mock.sent).toHaveLength(1);
    const raw = mock.sent[0].raw.toLowerCase();
    expect(raw.startsWith('0x02')).toBe(true);
    expect(raw).toContain(RECIPIENT.slice(2).toLowerCase());
    expect(raw).toContain('2386f26fc10000');
    expect(raw).not.toContain('a9059cbb');
  });

  test('rejects an invalid address, an empty amount and an over-balance amount', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });
    await page.getByTestId('eth-withdraw-ETH').click();
    await expect(page.getByTestId('withdraw-form')).toBeAttached({ timeout: 15000 });

    // Invalid (too short) address.
    await page.getByTestId('withdraw-to').fill('0x1234');
    await page.getByTestId('withdraw-amount').fill('0.1');
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-error')).toContainText('valid Ethereum address');

    // Empty amount.
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('');
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-error')).toContainText('valid amount');

    // More than the 1 ETH balance.
    await page.getByTestId('withdraw-amount').fill('5');
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-error')).toContainText('Insufficient balance');

    expect(mock.sent).toHaveLength(0);
  });

  test('clears the stale fee preview when the amount is emptied', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('1.5');
    await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });

    // Clearing the amount while an estimate is in flight used to leave the
    // cancelled request's "Estimating…" state behind forever.
    await page.getByTestId('withdraw-amount').fill('');
    await expect(page.getByTestId('withdraw-fee')).toContainText(
      'Enter a valid address and amount',
      { timeout: 15000 }
    );
    await expect(page.getByTestId('withdraw-fee')).not.toContainText(/estimating/i);
    expect(mock.sent).toHaveLength(0);
  });

  test('adds a custom ERC-20 token by contract and keeps it across reloads', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });

    await page.getByTestId('eth-add-token').click();
    await page.getByTestId('eth-token-address').fill(CUSTOM_TOKEN);
    await page.getByTestId('eth-token-add').click();
    await expect(page.getByTestId('eth-asset-TESTX')).toBeAttached({ timeout: 15000 });

    // A reload on /ethereum would 404 (the e2e web server has no SPA
    // fallback); boot from / and navigate again — the token list is persisted.
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-asset-TESTX')).toBeAttached({ timeout: 15000 });
  });

  test('reports a missing RPC proxy as not configured', async ({ page }) => {
    // `/nope` is answered by the static server with 404 (or the SPA fallback),
    // never JSON-RPC — the screen must say "not configured", not a parse error.
    await injectEcWallet(page, '/nope');
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-error')).toContainText('No Ethereum RPC endpoint configured', {
      timeout: 20000,
    });
  });
});

test.describe('USDT deposit (exchange style)', () => {
  test('discards a late address when the asset changes and never shows a stale QR', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(
      ([api]) => localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' })),
      [mock.url] as const,
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    await page.route(`${mock.url}/deposit-address?*`, async (route) => {
      calls += 1;
      await held;
      await route.fulfill({ json: { address: DEPOSIT_TARGET } });
    });
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);

    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect.poll(() => calls).toBe(1);
    // The pending USDT lookup must not leave a copyable destination (or a QR)
    // on screen while the current selection has no resolved address.
    await expect(page.getByTestId('deposit-address-card')).toHaveCount(0);
    await expect(page.getByTestId('deposit-copy-address')).toHaveCount(0);
    await expect(page.getByTestId('deposit-submit')).toHaveCount(0);

    // Switch to the direct ETH asset before the USDT response arrives. The
    // screen must show this wallet's ETH address, not the issuer's USDT target.
    await page.getByTestId('deposit-back').click();
    await page.getByTestId('deposit-back').click();
    await page.getByTestId('deposit-coin-ETH').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect(page.getByTestId('deposit-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });
    release();
    // The late USDT response is discarded, even if it lands after ETH is shown.
    await expect(page.getByTestId('deposit-address')).toHaveText(ETH_ADDRESS);
    await expect(page.getByTestId('deposit-address-card')).not.toContainText(DEPOSIT_TARGET);
  });

  test('recovers a transient issuer address failure with Retry, not Settings', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api })), mock.url);
    mock.control.depositAddressFailures = 1;
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    await expect(page.getByTestId('deposit-address-error')).toContainText('issuer temporarily unavailable', { timeout: 15000 });
    // A 503 is transient: Settings cannot fix it, so only Retry is offered.
    await expect(page.getByTestId('deposit-open-settings')).toHaveCount(0);
    await page.getByTestId('deposit-address-retry').click();
    await expect(page.getByTestId('deposit-address')).toHaveText(DEPOSIT_TARGET, { timeout: 15000 });
    await expect(page.getByTestId('deposit-address-error')).toHaveCount(0);
  });

  test('offers Settings when the issuer path is wrong (a permanent 404)', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api })), mock.url);
    // A wrong path or a revoked token cannot be fixed by retrying the same URL.
    mock.control.depositAddressFailures = 1;
    mock.control.depositAddressStatus = 404;
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    await expect(page.getByTestId('deposit-address-error')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('deposit-open-settings')).toBeVisible();
  });

  test('recovers the redemption catalog and cancels an obsolete fee preview', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api })), mock.url);
    let online = false;
    await page.route(`${mock.url}/assets`, route => route.fulfill({
      status: online ? 200 : 503, json: online ? { items: [{ assetId: 'usdt', symbol: 'USDT', decimals: 6,
        l1TokenId: 'aa11', redemptionAddress: DEPOSIT_TARGET }] } : {},
    }));
    await page.goto('/');
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect(page.getByTestId('deposit-address')).toHaveText(DEPOSIT_TARGET);
    online = true;
    await page.getByTestId('redeem-amount').fill('1');
    await page.getByTestId('redeem-destination').fill(RECIPIENT);
    await page.getByTestId('redeem-submit').click();
    await expect(page.getByTestId('redeem-funding-hint')).toContainText(DEPOSIT_TARGET);
    await expect(page.getByTestId('redeem-error')).toContainText('No USDT balance');

    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route(`${mock.url}/`, async route => {
      if (route.request().postDataJSON()?.method === 'eth_estimateGas') await pending;
      await route.continue();
    });
    try {
      await page.getByTestId('deposit-amount').fill('2');
      await expect(page.getByTestId('deposit-fee')).toContainText(/estimating/i);
      await page.getByTestId('deposit-amount').fill('');
      await expect(page.getByTestId('deposit-fee')).not.toContainText(/estimating/i);
      await expect(page.getByTestId('deposit-submit')).toBeDisabled();
    } finally { release(); }
    expect(mock.sent).toHaveLength(0);
  });

  test('coin -> network -> per-user address, pays the issuer and tracks the deposit', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(
      ([api]) => {
        localStorage.setItem(
          'eth.bridge',
          JSON.stringify({ apiUrl: api, issuerAddress: '', minUsdt: '1' })
        );
      },
      [mock.url] as const
    );
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);

    // Step 1: coin, step 2: network (Binance-style pickers).
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    // Step 3: the user's own address from the issuer API, warnings + min.
    await expect(page.getByTestId('deposit-address')).toHaveText(DEPOSIT_TARGET, { timeout: 15000 });
    await expect(page.getByTestId('deposit-warning')).toContainText('Ethereum (ERC-20)');
    await expect(page.getByTestId('deposit-address-card')).toContainText('personal deposit address');
    await expect(page.getByTestId('deposit-address-card')).toContainText('Minimum deposit: 1');
    // The issuer keys per-user addresses by the L1 account, not the 0x address,
    // and the page must name USDT so a multi-asset issuer allocates the right one.
    expect(mock.depositQueries.account).toBe(BTC_ADDRESS);
    expect(mock.depositQueries.assetId).toBe('usdt');
    expect(await page.locator('[data-testid="deposit-address-card"] svg').count()).toBeGreaterThan(0);

    // Redeem: the L1 key signs the destination and the L1 funding tx; the
    // issuer receives the proof. A pasted hash skips the on-chain send, which
    // this mock has no L1 node for.
    await expect(page.getByTestId('redeem-card')).toBeVisible();
    await expect(page.getByTestId('redeem-fee')).toContainText('fee-free');
    await expect(page.getByTestId('redeem-expiry')).toContainText('10 minutes');
    await page.getByTestId('redeem-amount').fill('5');
    await page.getByTestId('redeem-destination').fill(RECIPIENT);
    await page.getByTestId('redeem-funding-tx').fill(`0x${'ab'.repeat(32)}`);
    await page.getByTestId('redeem-submit').click();
    await expect(page.getByTestId('redeem-notice')).toContainText('op-redeem', { timeout: 20000 });
    expect(mock.redeemRequests).toHaveLength(1);
    expect(mock.redeemRequests[0]).toMatchObject({
      account: BTC_ADDRESS,
      assetId: 'usdt',
      amount: '5000000',
      destination: RECIPIENT,
      l1TxHash: `0x${'ab'.repeat(32)}`,
      keyType: 'EC',
    });
    expect(String(mock.redeemRequests[0]!.signature)).toMatch(/^[0-9a-f]+$/);
    expect(String(mock.redeemRequests[0]!.publicKey)).toMatch(/^[0-9a-f]+$/);

    // Below the minimum is rejected without broadcasting.
    await page.getByTestId('deposit-amount').fill('0.5');
    await page.getByTestId('deposit-submit').click();
    await expect(page.getByTestId('deposit-error')).toContainText('Minimum deposit is 1');
    expect(mock.sent).toHaveLength(0);

    // Pay the deposit from this wallet: an ERC-20 transfer to the issuer
    // address, tracked as a pending deposit row.
    await page.getByTestId('deposit-amount').fill('2');
    await page.getByTestId('deposit-submit').click();
    await expect(page.getByTestId('deposit-notice')).toContainText('Deposit sent', { timeout: 20000 });
    await expect(page.getByTestId('deposit-history')).toContainText('+2 USDT');
    await expect(page.getByTestId('deposit-history')).toContainText('Pending');

    expect(mock.sent).toHaveLength(1);
    const raw = mock.sent[0].raw.toLowerCase();
    expect(raw.startsWith('0x02')).toBe(true);
    expect(raw).toContain(USDT_CONTRACT);
    expect(raw).toContain('2222222222222222222222222222222222222222');
    expect(raw).toContain('a9059cbb');

    // The same pending record is a deposit payment, not a withdrawal: the
    // Withdraw history must label it so it is not mistaken for money sent out
    // to a personal address.
    await page.getByTestId('deposit-tab-withdraw').click();
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await expect(page.getByTestId('withdraw-history')).toContainText('Deposit payment', { timeout: 15000 });
  });

  test('does not broadcast a token deposit without native gas for the fee', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' })), mock.url);
    mock.control.nativeBalance = 0n;
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect(page.getByTestId('deposit-address')).toHaveText(DEPOSIT_TARGET, { timeout: 15000 });
    await expect(page.getByTestId('deposit-native-available')).toContainText('0 ETH', { timeout: 15000 });

    await page.getByTestId('deposit-amount').fill('2');
    await expect(page.getByTestId('deposit-fee')).toContainText('Network fee up to', { timeout: 15000 });
    await page.getByTestId('deposit-submit').click();
    await expect(page.getByTestId('deposit-error')).toContainText('Not enough ETH for the network fee');
    expect(mock.sent).toHaveLength(0);
  });

  test('refreshes a pending issuer deposit without a reload', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' })), mock.url);
    const hash = `0x${'ee'.repeat(32)}`;
    mock.control.bridgeDeposits = [{ hash, amount: '3', status: 'pending' }];
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect(page.getByTestId('deposit-history')).toContainText('Pending', { timeout: 15000 });

    mock.control.bridgeDeposits = [{ hash, amount: '3', status: 'credited' }];
    // The page polls while a pending row exists (15 s), so no reload is needed.
    await expect(page.getByTestId('deposit-history')).toContainText('Credited', { timeout: 25000 });
  });

  test('shows a sped-up deposit payment as sent, not failed', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => {
      localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' }));
      const base = {
        symbol: 'USDT',
        amount: '1.5',
        to: '0x2222222222222222222222222222222222222222',
        network: 'Ethereum',
        at: 1,
        chainId: 1,
        kind: 'deposit',
      };
      localStorage.setItem('eth.withdrawals', JSON.stringify([
        // The original never mined: a Speed up replaced it at the same nonce.
        { ...base, hash: `0x${'11'.repeat(32)}`, status: 'replaced', replacedBy: `0x${'22'.repeat(32)}` },
        { ...base, hash: `0x${'22'.repeat(32)}`, status: 'success' },
      ]));
    }, mock.url);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    // Exactly one row, for the transaction that actually went out. Reading the
    // replaced original's status used to say "Failed" and invite a second send.
    await expect(page.getByTestId('deposit-history-row')).toHaveCount(1, { timeout: 15000 });
    await expect(page.getByTestId('deposit-history')).toContainText('Pending');
    await expect(page.getByTestId('deposit-history')).not.toContainText('Failed');
  });

  test('shows one pending deposit row while a speed-up replacement is still unmined', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => {
      localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' }));
      const base = {
        symbol: 'USDT',
        amount: '1.5',
        to: '0x2222222222222222222222222222222222222222',
        network: 'Ethereum',
        at: 1,
        chainId: 1,
        kind: 'deposit',
        from: '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
      };
      localStorage.setItem('eth.withdrawals', JSON.stringify([
        // A Speed up selects the replacement immediately; the original is still
        // `pending` (not yet marked `replaced`), so following only `replaced`
        // listed the same payment twice.
        { ...base, hash: `0x${'33'.repeat(32)}`, nonce: '0', status: 'pending', replacedBy: `0x${'44'.repeat(32)}` },
        { ...base, hash: `0x${'44'.repeat(32)}`, nonce: '0', status: 'pending' },
      ]));
    }, mock.url);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    await expect(page.getByTestId('deposit-history-row')).toHaveCount(1, { timeout: 15000 });
    await expect(page.getByTestId('deposit-history')).toContainText('Pending');
  });

  test('shows one failed deposit row when a speed-up replacement reverted', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => {
      localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' }));
      const base = {
        symbol: 'USDT',
        amount: '1.5',
        to: '0x2222222222222222222222222222222222222222',
        network: 'Ethereum',
        at: 1,
        chainId: 1,
        kind: 'deposit',
        from: '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
      };
      localStorage.setItem('eth.withdrawals', JSON.stringify([
        { ...base, hash: `0x${'55'.repeat(32)}`, nonce: '0', status: 'pending', replacedBy: `0x${'66'.repeat(32)}` },
        { ...base, hash: `0x${'66'.repeat(32)}`, nonce: '0', status: 'failed' },
      ]));
    }, mock.url);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    // One row for the transaction that was actually mined (and reverted), not a
    // second "Failed" row for the original that never went out.
    await expect(page.getByTestId('deposit-history-row')).toHaveCount(1, { timeout: 15000 });
    await expect(page.getByTestId('deposit-history')).toContainText('Failed');
  });

  test('does not list a deposit payment signed by another wallet', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(api => {
      localStorage.setItem('eth.bridge', JSON.stringify({ apiUrl: api, minUsdt: '1' }));
      localStorage.setItem('eth.withdrawals', JSON.stringify([{
        hash: `0x${'77'.repeat(32)}`,
        symbol: 'USDT',
        amount: '4',
        to: '0x2222222222222222222222222222222222222222',
        network: 'Ethereum',
        at: 1,
        chainId: 1,
        kind: 'deposit',
        status: 'pending',
        from: '0x7777777777777777777777777777777777777777',
      }]));
    }, mock.url);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-USDT').click();
    await page.getByTestId('deposit-network-ethereum').click();

    await expect(page.getByTestId('deposit-address')).toHaveText(DEPOSIT_TARGET, { timeout: 15000 });
    await expect(page.getByTestId('deposit-history-row')).toHaveCount(0);
  });

  test('deposits direct ETH on Sepolia when that network is selected', async ({ page }) => {
    await injectEcWallet(page);
    mock.control.chainId = 11155111;
    await page.addInitScript(() => {
      const raw = localStorage.getItem('eth.settings');
      const settings = raw ? JSON.parse(raw) : {};
      localStorage.setItem('eth.settings', JSON.stringify({ ...settings, network: 'sepolia' }));
    });
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-ETH').click();
    await page.getByTestId('deposit-network-sepolia').click();
    await expect(page.getByTestId('deposit-address')).toHaveText(ETH_ADDRESS, { timeout: 15000 });
    // Direct receive: no issuer address or pay-from-wallet card is involved.
    await expect(page.getByTestId('deposit-address-card')).toContainText('Sepolia');
    await expect(page.getByTestId('deposit-pay-card')).toHaveCount(0);
  });

  test('shows a direct ETH deposit as pending until 12 confirmations', async ({ page }) => {
    await injectEcWallet(page);
    mock.control.headBlock = 4091; // index deposit is at block 4090 → 2 confirmations
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoDeposit(page);
    await page.getByTestId('deposit-coin-ETH').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect(page.getByTestId('deposit-history')).toContainText('Confirming (2/12)', { timeout: 15000 });

    mock.control.headBlock = 4101; // 12 confirmations
    // Re-entering the step re-reads the head/history immediately.
    await page.getByTestId('deposit-back').click();
    await page.getByTestId('deposit-network-ethereum').click();
    await expect(page.getByTestId('deposit-history')).toContainText('Credited', { timeout: 15000 });
  });
});

test.describe('Withdraw (exchange style)', () => {
  test('asset -> network -> address/amount signs an ERC-20 transfer', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);

    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('1.5');
    await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });
    await expect(page.getByTestId('withdraw-gas-presets')).toContainText('Slow');
    await page.getByTestId('withdraw-submit').click();

    await expect(page.getByTestId('withdraw-notice')).toContainText('Transaction sent', { timeout: 20000 });
    await expect(page.getByTestId('withdraw-history')).toContainText('Confirmed', { timeout: 20000 });

    expect(mock.sent).toHaveLength(1);
    const raw = mock.sent[0].raw.toLowerCase();
    expect(raw.startsWith('0x02')).toBe(true);
    expect(raw).toContain(USDT_CONTRACT);
    expect(raw).toContain('a9059cbb');
  });

  test('refuses a withdrawal when the native gas balance cannot pay the fee', async ({ page }) => {
    await injectEcWallet(page);
    mock.control.nativeBalance = 0n;
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('1.5');
    await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-error')).toContainText('Not enough ETH for the network fee');
    expect(mock.sent).toHaveLength(0);
  });

  test('keeps the saved address book and withdrawal history across a reload', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();

    // Save the recipient with a label, then send.
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-save-address').click();
    await page.getByTestId('withdraw-save-label').fill('Binance');
    await page.getByTestId('withdraw-save-confirm').click();
    await expect(page.getByTestId('withdraw-saved-addresses')).toContainText('Binance');

    await page.getByTestId('withdraw-amount').fill('1.5');
    await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-notice')).toContainText('Transaction sent', { timeout: 20000 });
    await expect(page.getByTestId('withdraw-history')).toContainText('Confirmed', { timeout: 20000 });

    // Reload the app and reopen the form: the address book and the history
    // were persisted on the device (not just in component state).
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await expect(page.getByTestId('withdraw-saved-addresses')).toContainText('Binance', { timeout: 15000 });
    await expect(page.getByTestId('withdraw-history')).toContainText('Confirmed');
    await expect(page.getByTestId('withdraw-history-row')).toHaveCount(1);

    // Tapping the chip fills the recipient; Clear removes the history.
    await page.getByTestId('withdraw-use-saved-7E5F45').click();
    await expect(page.getByTestId('withdraw-to')).toHaveValue(RECIPIENT);
    await page.getByTestId('withdraw-clear-history').click();
    await expect(page.getByTestId('withdraw-history')).toContainText('No withdrawals yet');
  });

  test('refuses to send to the wallet own address', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(ETH_ADDRESS);
    await page.getByTestId('withdraw-amount').fill('1');
    // No fee estimate is possible for the wallet's own address (the builder
    // rejects it), so submit straight away and assert the rejection.
    await page.getByTestId('withdraw-submit').click();
    await expect(page.getByTestId('withdraw-error')).toContainText('own address', { timeout: 20000 });
    expect(mock.sent).toHaveLength(0);
  });

  test('never sends a withdrawal the chain says would revert', async ({ page }) => {
    await injectEcWallet(page);
    mock.control.estimateRevert = true;
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('1.5');

    await expect(page.getByTestId('withdraw-error')).toContainText('transfer amount exceeds balance', {
      timeout: 15000,
    });
    await expect(page.getByTestId('withdraw-submit')).toBeDisabled();
    expect(mock.sent).toHaveLength(0);
  });

  test('shows an unreadable balance as unavailable, not zero', async ({ page }) => {
    await injectEcWallet(page);
    mock.control.balanceError = true;
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoEthereum(page);
    await expect(page.getByTestId('eth-balance-ETH')).toHaveText('—', { timeout: 15000 });
    await expect(page.getByTestId('eth-balance-unavailable-ETH')).toContainText('Balance unavailable');

    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-ETH').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await expect(page.getByTestId('withdraw-available')).toContainText('Balance unavailable');
    // Max is unavailable (not a fake zero) while the balance is unknown.
    await expect(page.getByTestId('withdraw-max')).toBeDisabled();
    await expect(page.getByTestId('withdraw-amount')).toHaveValue('');

    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await page.getByTestId('withdraw-amount').fill('0.1');
    await page.getByTestId('withdraw-submit').click();
    // Unknown is not "insufficient"; the send is refused with the real reason.
    await expect(page.getByTestId('withdraw-error')).toContainText('Balance unavailable');
    expect(mock.sent).toHaveLength(0);
  });

  test('shows the full checksummed recipient and warns only for a new address', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(RECIPIENT);

    await expect(page.getByTestId('withdraw-recipient-full')).toContainText(RECIPIENT);
    await expect(page.getByTestId('withdraw-first-time-warning')).toBeVisible();

    // Saving the address makes it a known recipient; the warning goes away.
    await page.getByTestId('withdraw-save-address').click();
    await page.getByTestId('withdraw-save-confirm').click();
    await expect(page.getByTestId('withdraw-first-time-warning')).toHaveCount(0);

    // A previously saved address is not "first time" either (reopen the app).
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await page.getByTestId('withdraw-to').fill(RECIPIENT);
    await expect(page.getByTestId('withdraw-first-time-warning')).toHaveCount(0);
  });

  test('scans an EIP-681 QR and rejects another chain', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();

    await page.getByTestId('withdraw-scan').click();
    await page.getByTestId('qr-manual-input').fill(
      `ethereum:0x${USDT_CONTRACT}@1/transfer?address=${RECIPIENT}&uint256=1500000`
    );
    await page.getByTestId('qr-manual-apply').click();
    await expect(page.getByTestId('withdraw-to')).toHaveValue(RECIPIENT);
    await expect(page.getByTestId('withdraw-amount')).toHaveValue('1.5');

    await page.getByTestId('withdraw-scan').click();
    await page.getByTestId('qr-manual-input').fill(`ethereum:${RECIPIENT}@11155111`);
    await page.getByTestId('qr-manual-apply').click();
    await expect(page.getByTestId('withdraw-error')).toContainText('another network');
  });

  test('keeps tracking a withdrawal after leaving the screen (one notice)', async ({ page }) => {
    await injectEcWallet(page);
    // Hold the receipt until after the user has left /withdraw, so the final
    // state really is resolved by the app-wide watcher (not the screen).
    mock.control.holdReceipts = true;
    try {
      await page.goto('/');
      await page.waitForTimeout(1500);
      await gotoWithdraw(page);
      await page.getByTestId('withdraw-asset-USDT').click();
      await page.getByTestId('withdraw-network-ethereum').click();
      await page.getByTestId('withdraw-to').fill(RECIPIENT);
      await page.getByTestId('withdraw-amount').fill('1.5');
      await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });
      await page.getByTestId('withdraw-submit').click();
      await expect(page.getByTestId('withdraw-notice')).toContainText('Transaction sent', { timeout: 20000 });

      // Leave /withdraw before the transaction is mined.
      await openNavigation(page);
      await page.getByTestId('sidebar-brand').click();
      // expo-router keeps the previous stack entry mounted but hidden.
      await expect(page.getByTestId('withdraw-screen')).not.toBeVisible();

      const countNotices = () => page.evaluate(() => {
        const raw = localStorage.getItem('notifications.messages') ?? '[]';
        return (JSON.parse(raw) as Array<{ title: string }>).filter(
          (m) => m.title === 'Ethereum transaction confirmed'
        ).length;
      });
      await expect.poll(countNotices, { timeout: 10000 }).toBe(0);

      // Mine it after the screen is gone: the app-wide watcher must finalize
      // the row and announce it.
      mock.confirmAll();
      await expect.poll(countNotices, { timeout: 25000 }).toBe(1);

      // Exactly one notice for this hash, even after another poll tick.
      await page.waitForTimeout(7000);
      expect(await countNotices()).toBe(1);
    } finally {
      mock.control.holdReceipts = false;
    }
  });

  test('speeds up and cancels a pending withdrawal at the same nonce', async ({ page }) => {
    await injectEcWallet(page);
    mock.control.holdReceipts = true;
    try {
      await page.goto('/');
      await page.waitForTimeout(1500);
      await gotoWithdraw(page);
      await page.getByTestId('withdraw-asset-USDT').click();
      await page.getByTestId('withdraw-network-ethereum').click();
      await page.getByTestId('withdraw-to').fill(RECIPIENT);
      await page.getByTestId('withdraw-amount').fill('1.5');
      await expect(page.getByTestId('withdraw-fee')).toContainText('Network fee up to', { timeout: 15000 });
      await page.getByTestId('withdraw-submit').click();
      await expect(page.getByTestId('withdraw-notice')).toContainText('Transaction sent', { timeout: 20000 });

      // A second send is blocked while this one is pending.
      await page.getByTestId('withdraw-to').fill(RECIPIENT);
      await page.getByTestId('withdraw-amount').fill('1');
      await expect(page.getByTestId('withdraw-pending-block')).toBeVisible();
      await expect(page.getByTestId('withdraw-submit')).toBeDisabled();
      expect(mock.sent).toHaveLength(1);

      const original = mock.sent[0].decoded;
      await page.getByTestId('withdraw-speed-up').click();
      await expect(page.getByTestId('withdraw-notice')).toContainText('Replacement transaction sent', {
        timeout: 20000,
      });
      await expect.poll(() => mock.sent.length).toBe(2);
      const speedUp = mock.sent[1].decoded;
      expect(speedUp.nonce).toBe(original.nonce);
      expect(speedUp.to.toLowerCase()).toBe(original.to.toLowerCase());
      expect(speedUp.data).toBe(original.data);
      expect(speedUp.maxFeePerGas * 8n).toBeGreaterThanOrEqual(original.maxFeePerGas * 9n);
      expect(speedUp.maxPriorityFeePerGas * 8n).toBeGreaterThanOrEqual(original.maxPriorityFeePerGas * 9n);

      // Cancel replaces the pending speed-up with a 0-value self transfer.
      await page.getByTestId('withdraw-cancel-tx').click();
      await expect.poll(() => mock.sent.length).toBe(3);
      const cancel = mock.sent[2].decoded;
      expect(cancel.nonce).toBe(original.nonce);
      expect(cancel.to.toLowerCase()).toBe(ETH_ADDRESS.toLowerCase());
      expect(cancel.value).toBe(0n);
      expect(cancel.data).toBe('0x');
    } finally {
      mock.control.holdReceipts = false;
    }
  });

  test('keeps a sped-up deposit payment identified as a deposit', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript(([to, token]) => {
      localStorage.setItem('eth.withdrawals', JSON.stringify([{
        hash: `0x${'33'.repeat(32)}`,
        symbol: 'USDT',
        amount: '1.5',
        to,
        network: 'Ethereum',
        at: 1,
        status: 'pending',
        chainId: 1,
        from: '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
        nonce: '0',
        gasLimit: '21000',
        maxFeePerGas: '1000000000',
        maxPriorityFeePerGas: '1000000000',
        txTo: token,
        value: '0',
        data: '0xa9059cbb',
        kind: 'deposit',
      }]));
    }, [RECIPIENT, `0x${USDT_CONTRACT}`] as const);
    mock.control.holdReceipts = true;
    try {
      await page.goto('/');
      await page.waitForTimeout(1500);
      await gotoWithdraw(page);
      await page.getByTestId('withdraw-asset-USDT').click();
      await page.getByTestId('withdraw-network-ethereum').click();
      await expect(page.getByTestId('withdraw-history')).toContainText('Deposit payment', {
        timeout: 15000,
      });

      await page.getByTestId('withdraw-speed-up').click();
      await expect(page.getByTestId('withdraw-notice')).toContainText('Replacement transaction sent', {
        timeout: 20000,
      });
      // The replacement row must keep `kind: deposit`, so its confirmation is
      // announced as a deposit payment, not as a withdrawal.
      await expect(page.getByTestId('withdraw-history')).toContainText('Deposit payment');
      mock.confirmAll();
      const depositNotices = () => page.evaluate(() => {
        const raw = localStorage.getItem('notifications.messages') ?? '[]';
        return (JSON.parse(raw) as Array<{ title: string }>).filter(
          (m) => m.title === 'Deposit payment confirmed'
        ).length;
      });
      await expect.poll(depositNotices, { timeout: 25000 }).toBe(1);
    } finally {
      mock.control.holdReceipts = false;
    }
  });

  test('does not offer Clear for pending-only history and labels Dismiss', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript((to) => {
      localStorage.setItem('eth.withdrawals', JSON.stringify([{
        hash: `0x${'44'.repeat(32)}`,
        symbol: 'USDT',
        amount: '1.5',
        to,
        network: 'Ethereum',
        at: 1,
        status: 'pending',
        chainId: 1,
        // A legacy row: no nonce/fees, so it can only be dismissed.
        from: '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
      }]));
    }, RECIPIENT);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();

    // Clear removes settled rows only, so a pending-only history must not
    // offer it (it used to claim "History cleared" and keep the row).
    await expect(page.getByTestId('withdraw-clear-history')).toHaveCount(0);
    await page.getByTestId('withdraw-dismiss').click();
    await expect(page.getByTestId('withdraw-history')).toContainText('Dismissed');
    await expect(page.getByTestId('withdraw-history')).not.toContainText('eth.state_dismissed');
  });

  test('never offers Dismiss for another account pending row', async ({ page }) => {
    await injectEcWallet(page);
    await page.addInitScript((to) => {
      localStorage.setItem('eth.withdrawals', JSON.stringify([{
        hash: `0x${'55'.repeat(32)}`,
        symbol: 'USDT',
        amount: '1.5',
        to,
        network: 'Ethereum',
        at: 1,
        status: 'pending',
        chainId: 1,
        from: `0x${'77'.repeat(20)}`,
      }]));
    }, RECIPIENT);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();

    // Another wallet's transaction is not this key's to dismiss: doing so
    // would silently remove its pending block from that wallet.
    await expect(page.getByTestId('withdraw-history-row')).toHaveCount(1, { timeout: 15000 });
    await expect(page.getByTestId('withdraw-dismiss')).toHaveCount(0);
    await expect(page.getByTestId('withdraw-pending-block')).toHaveCount(0);
  });

  test('drops a mainnet-only asset when the selected network becomes Sepolia', async ({ page }) => {
    await injectEcWallet(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoWithdraw(page);
    await page.getByTestId('withdraw-asset-USDT').click();
    await page.getByTestId('withdraw-network-ethereum').click();
    await expect(page.getByTestId('withdraw-form')).toBeAttached({ timeout: 15000 });

    // Switch the device network the way Settings does, then return to the
    // screen: the stale mainnet USDT asset must not survive the switch.
    mock.control.chainId = 11155111;
    await page.evaluate(() => {
      const raw = localStorage.getItem('eth.settings');
      const settings = raw ? JSON.parse(raw) : {};
      localStorage.setItem('eth.settings', JSON.stringify({ ...settings, network: 'sepolia' }));
    });
    // Leaving and returning through history re-focuses the existing screen
    // (the focus effect re-reads the chain); pushing it again would stack a
    // second instance.
    await openNavigation(page);
    await page.getByTestId('sidebar-brand').click();
    await page.waitForTimeout(500);
    await page.goBack();

    await expect(page.getByTestId('withdraw-asset-ETH').last()).toBeAttached({ timeout: 15000 });
    await expect(page.getByTestId('withdraw-asset-USDT')).toHaveCount(0);
    await expect(page.getByTestId('withdraw-form')).toHaveCount(0);
  });
});

test.describe('Ethereum wallet gating', () => {
  test('a wallet created by the app is dual-key and usable at once', async ({ page }) => {
    await disableFilePicker(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoKeys(page);

    // New wallets get a PQ key for Bigt-Ai and an EC key for Ethereum.
    await page.getByText('Create New Wallet').first().click();
    await page.getByText('Save with Password').first().click();
    const pw = page.locator('input[type="password"]');
    await pw.nth(0).fill('TestPassword123!');
    await pw.nth(1).fill('TestPassword123!');
    await page.getByText('Save Wallet').first().click();
    await expect(page.getByText('Wallet Saved Successfully!').first()).toBeAttached({ timeout: 30000 });
    await page.getByText('Done').first().click();
    await expect(page.getByTestId('keys-key-list')).toContainText('0x', { timeout: 15000 });

    await gotoEthereum(page);
    await expect(page.getByTestId('eth-ec-gate')).toHaveCount(0);
    await expect(page.getByTestId('eth-address')).toHaveText(/^0x[0-9a-fA-F]{40}$/, { timeout: 15000 });
  });

  test('a legacy PQ-only wallet shows the gate and can add an Ethereum key', async ({ page }) => {
    await disableFilePicker(page);
    // A post-quantum-only wallet (the shape of wallets created before the dual
    // key default). Built with the SDK so the ML-DSA key is valid.
    const sdk = (await import('bigt-ai-ts')) as any;
    const pq = sdk.PQKey.createNew();
    const address = sdk.Address.fromP2PKH(
      sdk.MainNetParams.get(),
      pq.getPubKeyHash()
    ).toBase58();
    await page.addInitScript(
      ([a, pub, priv]) => {
        const wallet = {
          keys: [{ address: a, pubkey: pub, privateKey: priv, keyType: 'PQ', role: 'bigt-ai' }],
        };
        localStorage.setItem('device.walletEncryptedContent', JSON.stringify(wallet));
        localStorage.setItem('device.walletAddress', a);
        localStorage.setItem('eth.settings', JSON.stringify({ network: 'mainnet', rpcUrl: '' }));
      },
      [address, pq.getPublicKeyAsHex(), pq.getPrivateKeyHex()] as const
    );
    await page.goto('/');
    await page.waitForTimeout(1500);

    await gotoEthereum(page);
    await expect(page.getByTestId('eth-ec-gate')).toBeAttached({ timeout: 15000 });
    await expect(page.getByTestId('eth-ec-gate')).toContainText('Ethereum needs a secp256k1');

    // Add the key from the gate, then the Ethereum address exists.
    await page.getByTestId('eth-ec-gate').getByRole('button').click();
    await expect(page.getByTestId('keys-add-eth-key')).toBeAttached({ timeout: 15000 });
    await page.getByTestId('keys-add-eth-key').click();
    await expect(page.getByTestId('keys-key-list')).toContainText('0x', { timeout: 15000 });

    // The address changed, so the user must be able to take the updated file
    // to a new phone: the export contains BOTH keys (PQ + EC).
    const downloadPromise = page.waitForEvent('download', { timeout: 20000 });
    await page.getByTestId('keys-export-wallet').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^wallet_.*\.json$/);
    const exportedPath = await download.path();
    const exported = JSON.parse(fs.readFileSync(exportedPath!, 'utf8')) as {
      keys?: Array<{ keyType?: string; address?: string }>;
    };
    expect(exported.keys).toHaveLength(2);
    expect(exported.keys?.some((k) => k.keyType === 'PQ')).toBe(true);
    expect(exported.keys?.some((k) => k.keyType === 'EC')).toBe(true);
    expect(exported.keys?.find((k) => k.keyType === 'PQ')?.address).toBe(address);

    // Back to the Ethereum screen (the Keys screen was pushed from its gate).
    await page.goBack();
    await expect(page.getByTestId('eth-screen')).toBeAttached({ timeout: 15000 });
    await expect(page.getByTestId('eth-address')).toHaveText(/^0x[0-9a-fA-F]{40}$/, { timeout: 15000 });
  });

  test('creates a new wallet that already has an Ethereum address', async ({ page }) => {
    await disableFilePicker(page);
    await page.goto('/');
    await page.waitForTimeout(1500);
    await gotoKeys(page);

    // New wallets are dual-key (PQ + EC), so there is no separate
    // "create legacy EC wallet" path.
    await page.getByText('Create New Wallet').first().click();
    await page.getByText('Save with Password').first().click();
    const pw = page.locator('input[type="password"]');
    await pw.nth(0).fill('TestPassword123!');
    await pw.nth(1).fill('TestPassword123!');
    await page.getByText('Save Wallet').first().click();
    await expect(page.getByText('Wallet Saved Successfully!').first()).toBeAttached({ timeout: 30000 });
    await page.getByText('Done').first().click();

    await gotoEthereum(page);
    await expect(page.getByTestId('eth-ec-gate')).toHaveCount(0);
    await expect(page.getByTestId('eth-address')).toHaveText(/^0x[0-9a-fA-F]{40}$/, { timeout: 15000 });
  });
});
