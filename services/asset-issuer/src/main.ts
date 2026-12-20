/**
 * Entry point.
 *
 * Binds the tested domain + HTTP layer to storage: Postgres when
 * `DATABASE_URL`/`POSTGRES_URL` is set, in-memory otherwise. The in-memory store
 * loses every operation on restart, including the idempotency keys, so the
 * service refuses to start outside `NETWORK=Test` without a database.
 */

import { assertAuthAllowsNetwork, authFromEnv } from './auth.js';
import { assetsFromEnv } from './config.js';
import { EvmChainClient } from './chain.evm.js';
import { BigtAiRedemptionVerifier, liquidCustodyRaw } from './l1.js';
import { createBigtAiWallet } from './l1.bigt-ai.js';
import { NodeOutputsSource, type OutputsSource } from './l1.read.js';
import { liveL1PayoutReady } from './signerMode.js';
import { buildServer } from './server.js';
import type { BridgeProbe } from './server.js';
import { MemoryStore, type Store } from './store.js';
import { PgStore } from './store.pg.js';
import { PaymentService } from './payments/service.js';
import { paymentsConfigFromEnv } from './payments/registry.js';
import { BigSaleService, bigSaleConfigFromEnv, withBigSaleAsset } from './payments/bigSale.js';

const port = Number(process.env.PORT ?? 8090);
// Accept both names: `DATABASE_URL` is the generic one, `POSTGRES_URL` matches
// the p2p-engine stack so one `.env` convention covers both services.
const databaseUrl = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
const rawNetwork = process.env.NETWORK ?? 'Test';
if (rawNetwork !== 'Test' && rawNetwork !== 'Mainnet') {
  // A typo must not silently select Test and skip the DB/auth gates.
  console.error(`[asset-issuer] NETWORK must be Test or Mainnet, got '${rawNetwork}'`);
  process.exit(1);
}
const network: 'Test' | 'Mainnet' = rawNetwork;

// Fail closed: no unauthenticated HTTP outside Test.
const auth = authFromEnv(process.env);
assertAuthAllowsNetwork(auth, network);

if (!databaseUrl && network !== 'Test') {
  console.error('[asset-issuer] refusing to start: DATABASE_URL (or POSTGRES_URL) is required outside Test');
  process.exit(1);
}

let store: Store;
const assets = assetsFromEnv(process.env.ASSETS_JSON);
const bigSaleConfig = bigSaleConfigFromEnv(process.env);
// Seed the internal BIG-sale asset when the product is enabled: operations have
// an asset FK, but the id must stay out of the public `/assets` list.
const seedAssets = bigSaleConfig.enabled ? withBigSaleAsset(assets, bigSaleConfig) : assets;
if (databaseUrl) {
  const pg = new PgStore(databaseUrl);
  await pg.seedAssets(seedAssets);
  store = pg;
} else {
  store = new MemoryStore();
  console.warn('[asset-issuer] WARNING: in-memory store — operations and idempotency keys are lost on restart');
}

// A redemption is only accepted when the L1 return can be verified. The signer
// is not needed for that: with an HSM/MPC mint key there is no `L1_ISSUER_KEY`
// here, so the return is read through the node's public outputs API for the
// published redemption addresses. Wired before `/assets` publishes any address,
// because the wallet funds the return *before* it submits the intent.
const redemptionAddresses = assets
  .filter((asset) => asset.enabled && asset.redemptionAddress)
  .map((asset) => asset.redemptionAddress as string);

// Verification always reads the address-indexed **history**, even when a local
// signing key is present: the wallet's spend-candidate view drops spent outputs,
// and the custody account pays unwrap payouts from the same address that
// receives wrap funding.
const outputsSource: OutputsSource | undefined = process.env.L1_URL
  ? redemptionAddresses.length > 0
    ? new NodeOutputsSource({
      url: process.env.L1_URL,
      addresses: redemptionAddresses,
    })
    : process.env.L1_ISSUER_KEY
      ? createBigtAiWallet({
        url: process.env.L1_URL,
        network,
        issuerKeyHex: process.env.L1_ISSUER_KEY,
      })
      : undefined
  : undefined;

const redemptionVerifier = outputsSource
  ? new BigtAiRedemptionVerifier(outputsSource, assets)
  : undefined;
// Publishing the redemption address is a promise that a return can be paid out.
// Require the release path too, not just verification.
const releaseReady = process.env.ALLOW_LIVE_TREASURY === '1'
  && !!process.env.TREASURY_RELEASE_COMMAND?.trim();
// A wrap is offered only when the ERC-20 mint adapter and its receipt check are
// both available. The wallet has already sent BIG by the time it posts the
// intent, so advertising a custody address without a minter loses funds.
const nodeOutputs = process.env.L1_URL && redemptionAddresses.length > 0
  ? new NodeOutputsSource({ url: process.env.L1_URL, addresses: redemptionAddresses })
  : undefined;
const evmRead = process.env.ETH_RPC_URL
  ? new EvmChainClient({
    rpcUrl: process.env.ETH_RPC_URL,
    assets,
    timeoutMs: Number(process.env.ETH_RPC_TIMEOUT_MS ?? 15_000) || 15_000,
  })
  : undefined;
// An unwrap can only be paid by the L1 signer. Advertising the per-user
// address without it would take the user's ERC-20 into custody with no
// settlement path. Resolve the signer exactly as the worker does: an explicit
// `L1_SIGNER=refusing` must win over a leftover L1_ISSUER_KEY, and local mode
// needs a real wallet URL, or `/assets` would promise a payout nobody can make.
const l1PayoutReady = liveL1PayoutReady(process.env);
if (process.env.ALLOW_LIVE_L1 === '1' && !l1PayoutReady) {
  console.error('[asset-issuer] L1 signing is enabled but no usable signer resolved; unwrap stays disabled');
}
const bridgeLive = process.env.BRIDGE_LIVE === '1';
const bridgeProbeTtlMs = Math.max(0, Number(process.env.BRIDGE_PROBE_TTL_MS ?? '') || 15_000);
const wrapReady = bridgeLive && releaseReady && !!evmRead && !!redemptionVerifier && !!nodeOutputs;
const unwrapReady = bridgeLive && l1PayoutReady && !!evmRead && !!nodeOutputs;
const bridgeProbe: BridgeProbe | undefined = evmRead && nodeOutputs
  ? {
    totalSupply: (asset) => evmRead.totalSupply(asset),
    supplyCap: (asset) => evmRead.cap(asset),
    custodyBalance: async (asset) => {
      if (!asset.bridge) throw new Error(`asset ${asset.assetId} is not a bridge asset`);
      const rows = await nodeOutputs.outputsFor(asset.bridge.l1CustodyAddress, asset.l1TokenId ?? 'bc');
      // Liquid only: history includes outputs a custody payout already spent
      // (and broadcasts still pending), which cannot back another unwrap.
      return liquidCustodyRaw(rows, asset.bridge.l1CustodyAddress);
    },
    // Unwrap-backed custody comes from the ledger's recorded unwraps, not a
    // `balanceOf` scan: a wrap mint to a per-user address is supply, not
    // custody, and counting it would hide an over-mint permanently.
    erc20Custody: (asset) => store.sumBridgeUnwraps(asset.assetId),
  }
  : undefined;

const paymentsConfig = paymentsConfigFromEnv(process.env);
const stripeGateway = paymentsConfig.gateways.find((gateway) => gateway.id === 'stripe');
const bigSaleReason = !bigSaleConfig.enabled
  ? undefined
  : !paymentsConfig.live || !stripeGateway
    ? 'Stripe is not configured'
    : !liveL1PayoutReady(process.env)
      ? 'L1 payout signing is not configured'
      : !process.env.L1_URL?.trim()
        ? 'L1 output verification is not configured'
        : undefined;
const bigSales = new BigSaleService({
  store,
  config: bigSaleConfig,
  ...(stripeGateway ? { gateway: stripeGateway } : {}),
  ready: bigSaleConfig.enabled && !bigSaleReason,
  ...(bigSaleReason ? { reason: bigSaleReason } : {}),
  now: () => new Date().toISOString(),
});
const payments = new PaymentService({
  store,
  assets,
  gateways: paymentsConfig.gateways,
  methods: paymentsConfig.methods,
  instantMaxRaw: paymentsConfig.instantMaxRaw,
  bankMinRaw: paymentsConfig.bankMinRaw,
  bankMaxRaw: paymentsConfig.bankMaxRaw,
  // Production must replace this flag with a real KYC/risk check. Without it a
  // captured card/Stripe payment is held for operator settlement.
  ...(process.env.PAYMENT_INSTANT_UNVERIFIED === '1'
    ? { instantAllowed: async () => true }
    : {}),
  returnUrl: paymentsConfig.returnUrl,
  cancelUrl: paymentsConfig.cancelUrl,
  now: () => new Date().toISOString(),
  bigSales,
});
if (!paymentsConfig.live || paymentsConfig.gateways.length === 0) {
  console.warn('[asset-issuer] USD instant payments disabled (PAYMENTS_LIVE/keys not configured); bank intake stays available');
}

const app = buildServer({
  store,
  assets,
  ...(process.env.CORS_ORIGIN ? { corsOrigin: process.env.CORS_ORIGIN } : {}),
  ...(process.env.DEPOSIT_XPUB ? { depositXpub: process.env.DEPOSIT_XPUB } : {}),
  ...(process.env.DEPOSIT_XPUB_PATH ? { depositXpubPath: process.env.DEPOSIT_XPUB_PATH } : {}),
  ...(process.env.DEPOSIT_ASSET_ID ? { defaultDepositAssetId: process.env.DEPOSIT_ASSET_ID } : {}),
  ...(process.env.MINT_API_TOKEN?.trim() ? { mintToken: process.env.MINT_API_TOKEN.trim() } : {}),
  ...(process.env.BANK_API_TOKEN?.trim() ? { bankToken: process.env.BANK_API_TOKEN.trim() } : {}),
  ...(payments ? { payments } : {}),
  bigSales,
  ...(redemptionVerifier
    ? { verifyRedemption: (op, asset) => redemptionVerifier.check(op, asset) }
    : {}),
  redemptionReady: releaseReady,
  bridgeWrapReady: wrapReady,
  bridgeUnwrapReady: unwrapReady,
  ...(bridgeProbe ? { bridgeProbe } : {}),
  bridgeProbeTtlMs,
  network,
  auth,
});

app
  .listen({ port, host: '0.0.0.0' })
  .then(() => console.log(`[asset-issuer] listening on :${port} (network=${network}, assets=${assets.length}, store=${databaseUrl ? 'postgres' : 'memory'})`))
  .catch((error) => {
    console.error('[asset-issuer] failed to start', error);
    process.exit(1);
  });
