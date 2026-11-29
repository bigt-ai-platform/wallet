import { test, expect, type Page } from '@playwright/test';
import { startEthRpcMock } from '../../eth-rpc-mock.mjs';

/**
 * BIG ↔ BIG.eth screen with an issuer and JSON-RPC mock. No chain, no funds.
 * It proves the screen only offers what the issuer published (contract,
 * custody address, limits, chain id), switches directions, drives wrap and
 * unwrap, and refuses a paused/wrong-network/unready bridge. The wrap test also
 * serves one funded BIG UTXO from a same-origin L1 stub so the L1 payment and
 * the signed intent payload can be asserted byte for byte.
 */

const EC_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const EC_PUB = '024e3b81af9c2234cad09d679ce6035ed1392347ce64ce405f5dcd36228a25de6e';
const BTC_ADDRESS = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';
const BIG_TOKEN = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23';
const CUSTODY = BTC_ADDRESS;
const DEPOSIT_TARGET = '0x2222222222222222222222222222222222222222';

const ASSET = {
  assetId: 'big',
  symbol: 'BIG',
  decimals: 6,
  l1TokenId: 'bc',
  redemptionAddress: CUSTODY,
  bridge: {
    evmToken: BIG_TOKEN,
    l1CustodyAddress: CUSTODY,
    chainId: 1,
    minWrapRaw: '1000000',
    maxWrapRaw: '1000000000000',
    minUnwrapRaw: '1000000',
    maxUnwrapRaw: '1000000000000',
    l1FeeFloatRaw: '100000000',
    paused: false,
    ready: true,
    wrapReady: true,
    unwrapReady: true,
  },
};

const STATUS = {
  assetId: 'big',
  reserveRaw: '1000000',
  supplyRaw: '1000000',
  onChainTotalSupply: '1000000',
  erc20CustodyRaw: '0',
  pendingWrapRaw: '0',
  admittedWrapRaw: '0',
  effectiveSupplyCapRaw: '100000000000000000',
  wrapHeadroomRaw: '99999000000',
  l1CustodyBalanceRaw: '200000000',
  paused: false,
  invariant: { supplyMatches: true, supplyWithinFlight: true, custodyCovers: true, ok: true },
  bridge: {
    evmToken: BIG_TOKEN,
    l1CustodyAddress: CUSTODY,
    chainId: 1,
    minWrapRaw: '1000000',
    maxWrapRaw: '1000000000000',
    minUnwrapRaw: '1000000',
    maxUnwrapRaw: '1000000000000',
    wrapReady: true,
    unwrapReady: true,
    paused: false,
  },
};

async function injectWallet(
  page: Page,
  rpcUrl: string,
  network: 'mainnet' | 'sepolia' = 'mainnet',
  l1Url = '',
) {
  await page.addInitScript(
    ([key, pub, address, rpc, net, l1]) => {
      const wallet = {
        keys: [{ address, pubkey: pub, privateKey: key, keyType: 'EC', network: 'Main' }],
      };
      localStorage.setItem('device.walletEncryptedContent', JSON.stringify(wallet));
      localStorage.setItem('device.walletAddress', address);
      localStorage.setItem('eth.settings', JSON.stringify({ network: net, rpcUrl: rpc }));
      // The web bundle normally bakes the issuer URL; a device override keeps
      // this spec independent of the build.
      localStorage.setItem(
        'eth.bridge',
        JSON.stringify({ apiUrl: `${window.location.origin}/issuer`, apiToken: '' })
      );
      if (l1) {
        // Point the L1 order chain at the spec's same-origin stub.
        localStorage.setItem(
          'settings.l1Chains',
          JSON.stringify([{ chainId: 'ordermatch', name: 'Main', url: l1 }])
        );
      }
    },
    [EC_KEY, EC_PUB, BTC_ADDRESS, rpcUrl, network, l1Url] as const
  );
}

/**
 * Same-origin L1 stub for the wrap direction. It serves one funded BIG UTXO
 * for the injected EC key and captures the signed L1 payment the app posts.
 * Returns the captured transactions plus the account the UTXO belongs to.
 */
async function installL1Mock(page: Page) {
  const sdk = (await import('../../../packages/bigt-ai-ts/dist/index.js')) as any;
  const params = sdk.MainNetParams.get();
  const key = sdk.ECKey.fromPrivate(
    Uint8Array.from(Buffer.from(EC_KEY, 'hex')),
    true,
  );
  const address = sdk.Address.fromKey(params, key).toBase58();
  const funding = new sdk.Transaction(params);
  const tokenBytes = Uint8Array.from([0xbc]); // 'bc' is a hex token id
  funding.addOutputAddress(
    new sdk.Coin(10_000_000n, tokenBytes),
    sdk.Address.fromKey(params, key),
  );
  const utxo = {
    hashHex: sdk.Utils.HEX.encode(funding.getHash().getBytes()),
    index: 0,
    blockHashHex: 'aa'.repeat(32),
    value: { value: '10000000', tokenHex: 'bc' },
    tokenId: 'bc',
    scriptHex: sdk.Utils.HEX.encode(funding.getOutputs()[0].getScriptBytes()),
    address,
    fromaddress: address,
    memo: '',
    coinbase: false,
    spendPending: false,
    spendPendingTime: 0,
    minimumsign: 0,
    confirmed: true,
    spent: false,
    time: 1_700_000_000,
  };
  const sent: Buffer[] = [];
  await page.route('**/l1mock/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/getBalances')) {
      return route.fulfill({
        json: {
          balance: [{ tokenHex: 'bc', value: '10000000' }],
          tokennames: { bc: { tokenname: 'BIG', decimals: 6 } },
        },
      });
    }
    if (url.endsWith('/getOutputs')) {
      return route.fulfill({ json: { outputs: [utxo] } });
    }
    if (url.endsWith('/submitTransaction')) {
      sent.push(route.request().postDataBuffer() ?? Buffer.alloc(0));
      return route.fulfill({ json: { result: true } });
    }
    return route.fulfill({ json: {} });
  });
  return {
    sent,
    address,
    params,
    /** Parse a captured L1 payment back into addresses/amounts/memo. */
    decode(buffer: Buffer) {
      const tx = sdk.Transaction.setTransaction2(params, new Uint8Array(buffer));
      const outputs = tx.getOutputs().map((output: any) => ({
        value: output.getValue().getValue() as bigint,
        address: output.getScriptPubKey().getToAddress(params).toBase58() as string,
      }));
      return {
        hash: tx.getHash().toString() as string,
        memo: (tx.getMemo() ?? '') as string,
        outputs,
      };
    },
  };
}


async function installIssuer(
  page: Page,
  options: {
    asset?: Record<string, unknown> | (() => Record<string, unknown>);
    status?: Record<string, unknown>;
    depositAddresses?: string[];
  } = {},
) {
  const assetOf = typeof options.asset === 'function'
    ? options.asset
    : () => options.asset ?? ASSET;
  const status = options.status ?? STATUS;
  const depositAddresses = options.depositAddresses ?? [];
  await page.route('**/issuer/assets*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [assetOf()] }),
    });
  });
  await page.route('**/issuer/bridge/status*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(status),
    });
  });
  await page.route('**/issuer/deposit-address*', async (route) => {
    depositAddresses.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ address: DEPOSIT_TARGET }),
    });
  });
  await page.route('**/issuer/deposits*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [] }),
    });
  });
}

async function openBridge(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /^(Open navigation menu|Menu)$/ }).first().click();
  const item = page.getByTestId('sidebar').getByRole('button', { name: 'BIG on Ethereum', exact: true });
  await expect(item).toBeVisible({ timeout: 10_000 });
  await item.click();
  await expect(page.getByTestId('big-bridge-screen')).toBeAttached({ timeout: 20_000 });
}

test('renders the issuer-published bridge and both directions', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    await installIssuer(page);
    await injectWallet(page, mock.url);
    await openBridge(page);

    await expect(page.getByText('BIG on Ethereum')).toBeVisible();
    await expect(page.getByText(CUSTODY)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(BIG_TOKEN)).toBeVisible();
    // 1,000,000 raw is one BIG; the status card must never print the raw value.
    await expect(page.getByTestId('big-bridge-status-supply'))
      .toContainText('Ledger supply 1 · reserve 1');
    await expect(page.getByTestId('big-bridge-status-supply')).not.toContainText('1000000');

    await page.getByText('Ethereum → L1').click();
    await expect(page.getByText(DEPOSIT_TARGET)).toBeVisible({ timeout: 20_000 });
  } finally {
    await mock.close();
  }
});

test('wraps BIG with the exact L1 payment, memo and intent', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const WRAP_CUSTODY = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
    const l1 = await installL1Mock(page);
    const intents: Array<Record<string, unknown>> = [];
    await installIssuer(page, {
      asset: {
        ...ASSET,
        redemptionAddress: WRAP_CUSTODY,
        bridge: { ...ASSET.bridge, l1CustodyAddress: WRAP_CUSTODY },
      },
    });
    await page.route('**/issuer/redeem-intents', async (route) => {
      intents.push(JSON.parse(route.request().postData() ?? '{}'));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'wrap-op-1', status: 'pending' }),
      });
    });
    await injectWallet(page, mock.url, 'mainnet', '/l1mock/');
    await openBridge(page);

    // The wrap tab is the default; the issuer-published custody address and
    // this wallet's own Ethereum address are shown in full.
    await expect(page.getByText(WRAP_CUSTODY)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('0x2c7536E3605D9C16a7a3D7b1898e529396a65c23')).toBeVisible();
    // The L1 stub serves 10,000,000 raw = 10 BIG, not "10000000".
    await expect(page.getByTestId('big-bridge-l1-balance'))
      .toContainText('L1 balance: 10', { timeout: 20_000 });
    await expect(page.getByTestId('big-bridge-l1-balance')).not.toContainText('10000000');

    await page.getByLabel('big-bridge-amount').fill('1');
    await expect(page.getByText('Wrap to Ethereum')).toBeEnabled({ timeout: 15_000 });
    await page.getByText('Wrap to Ethereum').click();
    await expect(page.getByText(/Wrap submitted/)).toBeVisible({ timeout: 30_000 });

    // Exactly one L1 payment: 1 BIG to the issuer-published custody address,
    // carrying the memo the issuer verifies for this account and amount.
    expect(l1.sent).toHaveLength(1);
    const payment = l1.decode(l1.sent[0]!);
    expect(payment.memo).toBe(`wallet-redeem:v1:big:1000000:${l1.address}`);
    const paid = payment.outputs.find((output: { address: string }) => output.address === WRAP_CUSTODY);
    expect(paid?.value).toBe(1_000_000n);

    // The signed intent names the same funding tx and the wallet's Ethereum
    // destination, and was signed by the Bigt-Ai key.
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      account: l1.address,
      assetId: 'big',
      amount: '1000000',
      destination: '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23',
      l1TxHash: payment.hash,
      keyType: 'EC',
    });
    expect(typeof intents[0]!.signature).toBe('string');
    expect((intents[0]!.signature as string).length).toBeGreaterThan(0);
  } finally {
    await mock.close();
  }
});

test('shows a failed wrap pending L1 funding in human BIG units', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const WRAP_CUSTODY = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
    const l1 = await installL1Mock(page);
    await installIssuer(page, {
      asset: {
        ...ASSET,
        redemptionAddress: WRAP_CUSTODY,
        bridge: { ...ASSET.bridge, l1CustodyAddress: WRAP_CUSTODY },
      },
    });
    // The L1 payment succeeds, then the intent is refused. The saved funding
    // row stays visible, and its amount must be a human 1 BIG, never the raw
    // 1,000,000 that used to be printed with a "BIG" label on the sheet.
    await page.route('**/issuer/redeem-intents', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'issuer down' }),
      });
    });
    await injectWallet(page, mock.url, 'mainnet', '/l1mock/');
    await openBridge(page);

    await expect(page.getByText(WRAP_CUSTODY)).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('big-bridge-amount').fill('1');
    await expect(page.getByText('Wrap to Ethereum')).toBeEnabled({ timeout: 15_000 });
    await page.getByText('Wrap to Ethereum').click();

    const row = page.getByTestId(/^big-bridge-pending-/).first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText('· 1');
    await expect(row).not.toContainText('· 1000000');
    expect(l1.sent).toHaveLength(1);
  } finally {
    await mock.close();
  }
});

test('re-checks a wrap and refuses a pause after the page loaded', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const WRAP_CUSTODY = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
    const l1 = await installL1Mock(page);
    let paused = false;
    await installIssuer(page, {
      asset: () => (paused
        ? {
          ...ASSET,
          redemptionAddress: undefined,
          bridge: { ...ASSET.bridge, l1CustodyAddress: undefined, paused: true },
        }
        : {
          ...ASSET,
          redemptionAddress: WRAP_CUSTODY,
          bridge: { ...ASSET.bridge, l1CustodyAddress: WRAP_CUSTODY },
        }),
    });
    await page.route('**/issuer/redeem-intents', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'should-not-happen', status: 'pending' }),
      });
    });
    await injectWallet(page, mock.url, 'mainnet', '/l1mock/');
    await openBridge(page);

    await expect(page.getByText(WRAP_CUSTODY)).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('big-bridge-amount').fill('1');

    // The page was opened while the bridge was live; the issuer pauses before
    // the user confirms. The L1 payment is irreversible, so the re-read must
    // refuse it rather than send and have the intent rejected.
    paused = true;
    await page.getByText('Wrap to Ethereum').click();
    // Both the pause blocker and the refusal notice carry this text.
    await expect(page.getByText(/bridge is paused/i).first()).toBeVisible({ timeout: 15_000 });
    expect(l1.sent).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('re-checks a wrap and refuses a rotated custody address', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const WRAP_CUSTODY = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
    const ROTATED = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';
    const l1 = await installL1Mock(page);
    let custody = WRAP_CUSTODY;
    await installIssuer(page, {
      asset: () => ({
        ...ASSET,
        redemptionAddress: custody,
        bridge: { ...ASSET.bridge, l1CustodyAddress: custody },
      }),
    });
    await page.route('**/issuer/redeem-intents', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'should-not-happen', status: 'pending' }),
      });
    });
    await injectWallet(page, mock.url, 'mainnet', '/l1mock/');
    await openBridge(page);

    await expect(page.getByText(WRAP_CUSTODY)).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('big-bridge-amount').fill('1');
    // Never pay an address the user did not review, even when both are valid.
    custody = ROTATED;
    await page.getByText('Wrap to Ethereum').click();
    await expect(page.getByText(/bridge terms changed/i)).toBeVisible({ timeout: 15_000 });
    expect(l1.sent).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('sends an unwrap to the issuer-published per-user address', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    await installIssuer(page);
    await injectWallet(page, mock.url);
    await openBridge(page);

    await page.getByText('Ethereum → L1').click();
    await expect(page.getByText(DEPOSIT_TARGET)).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('big-bridge-amount').fill('1');
    await expect(page.getByText('Unwrap to L1')).toBeEnabled({ timeout: 15_000 });
    await page.getByText('Unwrap to L1').click();
    await expect(page.getByText(/Unwrap sent/)).toBeVisible({ timeout: 20_000 });

    expect(mock.sent).toHaveLength(1);
    const tx = mock.sent[0]!;
    // The transaction targets the ERC-20 contract; the recipient is in calldata.
    expect(tx.decoded.to.toLowerCase()).toBe(BIG_TOKEN.toLowerCase());
    // ERC-20 transfer(address,uint256) to the issuer address, exactly 1 BIG (6 dp).
    expect(tx.decoded.data.toLowerCase().startsWith('0xa9059cbb')).toBe(true);
    expect(tx.decoded.data.toLowerCase()).toContain(DEPOSIT_TARGET.slice(2).toLowerCase());
    expect(tx.decoded.data.toLowerCase()).toContain('00000000000000000000000000000000000000000000000000000000000f4240');
  } finally {
    await mock.close();
  }
});

test('re-checks an unwrap and refuses a chain rotation after the page loaded', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    let chainId = 1;
    await installIssuer(page, {
      asset: () => ({
        ...ASSET,
        bridge: { ...ASSET.bridge, chainId },
      }),
    });
    await injectWallet(page, mock.url);
    await openBridge(page);

    await page.getByText('Ethereum → L1').click();
    await expect(page.getByText(DEPOSIT_TARGET)).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('big-bridge-amount').fill('1');
    await expect(page.getByText('Unwrap to L1')).toBeEnabled({ timeout: 15_000 });

    // The issuer rotates its Ethereum chain while the form is open. The page's
    // cached row still says chain 1, so only the pre-send re-read can stop the
    // transfer; BIG.eth sent on the old chain could never be settled.
    chainId = 11_155_111;
    await page.getByText('Unwrap to L1').click();
    await expect(page.getByText(/switch the Ethereum network/i).first()).toBeVisible({ timeout: 15_000 });
    expect(mock.sent).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('shows a pending wrap in history under the primary account', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    await installIssuer(page, {
      status: {
        ...STATUS,
        // A wrap is mined but not finalized: the health check stays green.
        onChainTotalSupply: '2000000',
        pendingWrapRaw: '1000000',
        invariant: {
          supplyMatches: false,
          supplyWithinFlight: true,
          custodyCovers: true,
          ok: true,
        },
      },
    });
    // A wrap is stored under the primary (Bigt-Ai) account, not the EC one.
    await page.route('**/issuer/deposits*', async (route) => {
      const url = route.request().url();
      const primary = url.includes(encodeURIComponent(BTC_ADDRESS));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: primary
            ? [{
              hash: 'ab'.repeat(32), amount: '1', status: 'pending',
              kind: 'wrap',
            }]
            : [],
        }),
      });
    });
    await injectWallet(page, mock.url);
    await openBridge(page);

    await expect(page.getByText(/wrap · 1/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Pending')).toBeVisible();
    await expect(page.getByText(/Ledger and on-chain checks agree/)).toBeVisible();
  } finally {
    await mock.close();
  }
});

test('shows an unverifiable bridge when the issuer cannot read on-chain state', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const l1 = await installL1Mock(page);
    await installIssuer(page, {
      status: {
        ...STATUS,
        onChainTotalSupply: null,
        erc20CustodyRaw: null,
        l1CustodyBalanceRaw: null,
        probeError: 'rpc down',
        invariant: {
          supplyMatches: null,
          supplyWithinFlight: null,
          custodyCovers: null,
          // A buggy issuer that still says ok must not override the probe error.
          ok: true,
        },
      },
    });
    await injectWallet(page, mock.url, 'mainnet', '/l1mock/');
    await openBridge(page);

    await expect(page.getByText(/could not read on-chain state \(rpc down\)/i))
      .toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Ledger and on-chain checks agree/)).toHaveCount(0);
    await page.getByLabel('big-bridge-amount').fill('1');
    // A failed probe is unknown state: the irreversible L1 payment must stay
    // disabled and a forced click must not send anything.
    await expect(page.getByTestId('big-bridge-submit')).toBeDisabled({ timeout: 15_000 });
    await expect(page.getByText(/bridge status cannot be verified/i)).toBeVisible();
    await page.getByTestId('big-bridge-submit').click({ force: true });
    await page.waitForTimeout(500);
    expect(l1.sent).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('disables a wrap when the contract mint cap has no headroom', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const l1 = await installL1Mock(page);
    await installIssuer(page, {
      status: {
        ...STATUS,
        reserveRaw: '100000000000000000',
        supplyRaw: '100000000000000000',
        onChainTotalSupply: '100000000000000000',
        l1CustodyBalanceRaw: '100000000000000000',
        effectiveSupplyCapRaw: '100000000000000000',
        wrapHeadroomRaw: '0',
        invariant: {
          supplyMatches: true,
          supplyWithinFlight: true,
          custodyCovers: true,
          ok: true,
        },
      },
    });
    await injectWallet(page, mock.url, 'mainnet', '/l1mock/');
    await openBridge(page);

    await page.getByLabel('big-bridge-amount').fill('1');
    await expect(page.getByTestId('big-bridge-submit')).toBeDisabled({ timeout: 15_000 });
    await expect(page.getByText(/no remaining cumulative mint capacity/i)).toBeVisible();
    await page.getByTestId('big-bridge-submit').click({ force: true });
    await page.waitForTimeout(500);
    expect(l1.sent).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('refuses an amount below the issuer minimum without sending', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    await installIssuer(page);
    await injectWallet(page, mock.url);
    await openBridge(page);

    await page.getByText('Ethereum → L1').click();
    await expect(page.getByText(DEPOSIT_TARGET)).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('big-bridge-amount').fill('0.5');
    await page.getByText('Unwrap to L1').click({ force: true });
    await page.waitForTimeout(500);
    expect(mock.sent).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('shows the pause notice and does not allocate a paused unwrap address', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    const pausedAsset = {
      ...ASSET,
      bridge: { ...ASSET.bridge, paused: true },
    };
    const pausedStatus = {
      ...STATUS,
      paused: true,
      bridge: { ...STATUS.bridge, paused: true },
    };
    const depositCalls: string[] = [];
    await installIssuer(page, {
      asset: pausedAsset,
      status: pausedStatus,
      depositAddresses: depositCalls,
    });
    await injectWallet(page, mock.url);
    await openBridge(page);

    await expect(page.getByText(/bridge is paused/i)).toBeVisible({ timeout: 20_000 });
    await page.getByText('Ethereum → L1').click();
    await expect(page.getByText(/bridge is paused/i)).toBeVisible();
    expect(depositCalls).toHaveLength(0);
  } finally {
    await mock.close();
  }
});

test('refuses both directions while the wallet is on another Ethereum chain', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    await installIssuer(page);
    await injectWallet(page, mock.url, 'sepolia');
    await openBridge(page);

    await expect(page.getByText(/switch the Ethereum network/i)).toBeVisible({ timeout: 20_000 });
    await page.getByText('Ethereum → L1').click();
    await expect(page.getByText(/switch the Ethereum network/i)).toBeVisible();
  } finally {
    await mock.close();
  }
});

test('treats a malformed custody address as unavailable', async ({ page }) => {
  const mock = await startEthRpcMock(0);
  try {
    await installIssuer(page, {
      asset: {
        ...ASSET,
        bridge: { ...ASSET.bridge, l1CustodyAddress: 'CUSTODY' },
      },
    });
    await injectWallet(page, mock.url);
    await openBridge(page);

    await expect(page.getByText(/bridge is unavailable/i)).toBeVisible({ timeout: 20_000 });
    // No Form/action is rendered at all, so the invalid custody string can
    // never become a payment target.
    await expect(page.getByLabel('big-bridge-amount')).toHaveCount(0);
  } finally {
    await mock.close();
  }
});
