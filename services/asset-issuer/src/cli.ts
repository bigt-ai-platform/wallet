/**
 * Issuer runner.
 *
 *   node dist/cli.js once      one scan -> execute -> attest pass (cron/CI)
 *   node dist/cli.js loop      the same, every INTERVAL_MS (default 60 s)
 *   node dist/cli.js attest    publish reserve attestations only
 *   node dist/cli.js health    print the solvency check and exit non-zero on breach
 *   node dist/cli.js refund ID mark an unclaimed unwrap whose ERC-20 was returned
 *                              off-chain as `refunded` (never paid later)
 *
 * Env:
 *   DATABASE_URL | POSTGRES_URL   required outside Test (never the memory store)
 *   ETH_RPC_URL                   enables ERC-20 deposit scanning
 *   L1_URL + L1_ISSUER_KEY        enables minting and redemption scanning
 *   ALLOW_LIVE_L1=1               required to actually sign a mint
 *   FROM_BLOCK                    deposit scan cursor (default 0)
 *   INTERVAL_MS                   loop interval (default 60000)
 *   DEPOSIT_XPUB                  account-level xpub for per-user addresses
 *   DEPOSIT_XPUB_PATH             non-hardened path below it (default 0)
 *   DEPOSIT_ASSET_ID              default asset for /deposit-address
 *   AUTH_MODE / API_TOKEN / API_HMAC_SECRET   serve auth (off is Test-only)
 *   DEPOSIT_XPRV                  signing xprv for `sweep` (never for `serve`)
 *   DEPOSIT_XPRV_PATH             non-hardened path below the xprv (default 0)
 *   SWEEP_MIN_RAW                 minimum token balance worth sweeping
 *   SWEEP_NATIVE_RESERVE_WEI      ETH left behind after gas
 *   SWEEP_GAS_LIMIT               fallback gas limit (default 65000)
 *   SWEEP_ASSET_ID                limit a sweep to one asset
 *   ALLOW_LIVE_SWEEP=1            actually sign and broadcast (default: plan)
 *
 * Nothing here holds a custody key: releases go through `RefusingTreasury`
 * until the HSM/MPC adapter is wired, so a misconfigured redeem fails loudly
 * instead of half-executing.
 */

import { writeFile } from 'node:fs/promises';
import { assertAuthAllowsNetwork, authFromEnv } from './auth.js';
import { EvmChainClient } from './chain.evm.js';
import { assetsFromEnv, type AssetConfig } from './config.js';
import { reconcile, type Operation } from './domain.js';
import { runOnce, type DepositVerifier, type L1Minter, type PayoutVerifier, type Treasury } from './executor.js';
import { resolveL1Signer } from './signerMode.js';
import { runSweep } from './sweep.evm.js';
import {
  CommandL1Minter,
  CommandSweepSigner,
  CommandTreasury,
  LocalSweepSigner,
  execCommandRunner,
  type SweepSigner,
} from './signers.js';
import { publishAttestations } from './attestation.js';
import {
  BigtAiL1Minter,
  BigtAiL1PayoutVerifier,
  BigtAiRedemptionVerifier,
  RefusingTreasury,
  composeChainClient,
  liquidCustodyRaw,
  type RedemptionMatch,
  type WalletLike,
} from './l1.js';
import { createBigtAiWallet } from './l1.bigt-ai.js';
import { NodeOutputsSource, type OutputsSource } from './l1.read.js';
import { buildServer } from './server.js';
import type { BridgeProbe } from './server.js';
import { MemoryStore, type Store } from './store.js';
import { PgStore } from './store.pg.js';
import { scanDeposits, scanRedemptions, ScanBudgetExceededError, type ChainClient } from './watcher.js';
import { composeDepositVerifier } from './payments/depositVerifier.js';
import { bigSaleConfigFromEnv, withBigSaleAsset, type BigSaleConfig } from './payments/bigSale.js';

export type Command = 'once' | 'loop' | 'attest' | 'health' | 'serve' | 'sweep' | 'refund';

export interface SweepConfig {
  live: boolean;
  minTokenRaw: bigint;
  nativeReserveWei: bigint;
  gasLimit: bigint;
  /** HSM/MPC signer command; preferred over the local xprv. */
  signCommand?: string;
  /** Local testnet/small-float signer. */
  xprv?: string;
  xprvPath: string;
  assetId?: string;
}

export interface CliOptions {
  command: Command;
  assets: AssetConfig[];
  fromBlock: number;
  intervalMs: number;
  databaseUrl?: string;
  ethRpcUrl?: string;
  /** Per-request deadline for the deposit scanner (default 15 s). */
  ethRpcTimeoutMs?: number;
  /** How long one pass may spend scanning before it settles (default 60 s). */
  scanBudgetMs: number;
  l1Url?: string;
  issuerKey?: string;
  live: boolean;
  network: 'Test' | 'Mainnet';
  /** L1 mint signer: local key, an external HSM/MPC command, or refusing. */
  l1Signer: 'local' | 'command' | 'refusing';
  l1MintCommand?: string;
  treasuryCommand?: string;
  treasuryLive: boolean;
  /** Operator switch for BIG <-> ERC-20 bridge work (BRIDGE_LIVE=1). */
  bridgeLive: boolean;
  /** Direct BIG purchase (Stripe WeChat CNY -> automatic L1 BIG payout). */
  bigSale: BigSaleConfig;
  /** `refund <operationId>`: terminal off-chain refund of an unclaimed row. */
  refundOperationId?: string;
  signerTimeoutMs: number;
  /** Operator credential for `/mint-requests`; absent = mint API disabled. */
  mintToken?: string;
  /** File touched after every `loop` pass, for a worker healthcheck. */
  heartbeatFile?: string;
  /** A claim older than this is treated as abandoned by a dead worker. */
  staleClaimMs: number;
  sweep: SweepConfig;
}

const COMMANDS: Command[] = ['once', 'loop', 'attest', 'health', 'serve', 'sweep', 'refund'];

function bigintEnv(env: NodeJS.ProcessEnv, name: string, fallback: string): bigint {
  const raw = (env[name] ?? fallback).trim();
  try {
    const value = BigInt(raw);
    if (value < 0n) throw new Error('negative');
    return value;
  } catch {
    throw new Error(`${name} must be a non-negative integer in smallest units, got '${raw}'`);
  }
}

export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const command = (argv[0] ?? 'once') as Command;
  if (!COMMANDS.includes(command)) {
    throw new Error(`unknown command '${command}' (use ${COMMANDS.join(', ')})`);
  }
  const header = env.DATABASE_URL ?? env.POSTGRES_URL;
  const rawNetwork = env.NETWORK ?? 'Test';
  if (rawNetwork !== 'Test' && rawNetwork !== 'Mainnet') {
    throw new Error(`NETWORK must be Test or Mainnet, got '${rawNetwork}'`);
  }
  const network: CliOptions['network'] = rawNetwork;
  if (!header && network !== 'Test') {
    throw new Error('DATABASE_URL (or POSTGRES_URL) is required outside Test');
  }

  const signer = resolveL1Signer(env);
  const l1MintCommand = signer.mintCommand;
  const rawSigner = signer.mode;
  const signerTimeoutMs = Number(env.SIGNER_TIMEOUT_MS ?? 30_000);
  if (!Number.isFinite(signerTimeoutMs) || signerTimeoutMs <= 0) {
    throw new Error('SIGNER_TIMEOUT_MS must be a positive number');
  }
  const staleClaimMs = Number(env.STALE_CLAIM_MS ?? 600_000);
  if (!Number.isFinite(staleClaimMs) || staleClaimMs <= 0) {
    throw new Error('STALE_CLAIM_MS must be a positive number');
  }
  const ethRpcTimeoutMs = Number(env.ETH_RPC_TIMEOUT_MS ?? 15_000);
  if (!Number.isSafeInteger(ethRpcTimeoutMs) || ethRpcTimeoutMs <= 0) {
    throw new Error('ETH_RPC_TIMEOUT_MS must be a positive integer');
  }
  const scanBudgetMs = Number(env.ETH_SCAN_BUDGET_MS ?? 60_000);
  if (!Number.isSafeInteger(scanBudgetMs) || scanBudgetMs <= 0) {
    throw new Error('ETH_SCAN_BUDGET_MS must be a positive integer');
  }
  if (!Number.isSafeInteger(signerTimeoutMs) || signerTimeoutMs > 2_147_483_647 || signerTimeoutMs >= staleClaimMs) {
    throw new Error('SIGNER_TIMEOUT_MS must be a supported timer interval below STALE_CLAIM_MS');
  }

  return {
    command,
    assets: assetsFromEnv(env.ASSETS_JSON),
    fromBlock: Number(env.FROM_BLOCK ?? 0) || 0,
    intervalMs: Number(env.INTERVAL_MS ?? 60000) || 60000,
    ...(header ? { databaseUrl: header } : {}),
    ...(env.ETH_RPC_URL ? { ethRpcUrl: env.ETH_RPC_URL } : {}),
    ethRpcTimeoutMs,
    scanBudgetMs,
    ...(env.L1_URL ? { l1Url: env.L1_URL } : {}),
    ...(env.L1_ISSUER_KEY ? { issuerKey: env.L1_ISSUER_KEY } : {}),
    live: env.ALLOW_LIVE_L1 === '1',
    network,
    l1Signer: rawSigner,
    ...(l1MintCommand ? { l1MintCommand } : {}),
    ...(env.TREASURY_RELEASE_COMMAND?.trim()
      ? { treasuryCommand: env.TREASURY_RELEASE_COMMAND.trim() }
      : {}),
    treasuryLive: env.ALLOW_LIVE_TREASURY === '1',
    bridgeLive: env.BRIDGE_LIVE === '1',
    bigSale: bigSaleConfigFromEnv(env),
    ...(command === 'refund'
      ? { refundOperationId: (argv[1] ?? env.REFUND_OPERATION_ID ?? '').trim() }
      : {}),
    signerTimeoutMs,
    ...(env.MINT_API_TOKEN?.trim() ? { mintToken: env.MINT_API_TOKEN.trim() } : {}),
    ...(env.HEARTBEAT_FILE?.trim() ? { heartbeatFile: env.HEARTBEAT_FILE.trim() } : {}),
    staleClaimMs,
    sweep: {
      live: env.ALLOW_LIVE_SWEEP === '1',
      minTokenRaw: bigintEnv(env, 'SWEEP_MIN_RAW', '0'),
      nativeReserveWei: bigintEnv(env, 'SWEEP_NATIVE_RESERVE_WEI', '0'),
      gasLimit: bigintEnv(env, 'SWEEP_GAS_LIMIT', '65000'),
      ...(env.SWEEP_SIGN_COMMAND?.trim() ? { signCommand: env.SWEEP_SIGN_COMMAND.trim() } : {}),
      ...(env.DEPOSIT_XPRV ? { xprv: env.DEPOSIT_XPRV } : {}),
      xprvPath: env.DEPOSIT_XPRV_PATH ?? env.DEPOSIT_XPUB_PATH ?? '0',
      ...(env.SWEEP_ASSET_ID || env.DEPOSIT_ASSET_ID
        ? { assetId: (env.SWEEP_ASSET_ID ?? env.DEPOSIT_ASSET_ID) as string }
        : {}),
    },
  };
}

export interface Pipeline {
  store: Store;
  assets: AssetConfig[];
  chain?: ChainClient;
  minter: L1Minter;
  treasury: Treasury;
  fromBlock: number;
  live: boolean;
  /**
   * Composite verifier: EVM receipts on chain, plus bank/PSP intents from their
   * durable intake rows. Always present so a fiat-only worker (no ETH_RPC_URL)
   * can settle; an EVM deposit with no on-chain client still fails closed.
   */
  verifyDeposit?: DepositVerifier;
  /** Set when the issuer L1 wallet exists; every release fails closed without it. */
  verifyRedemption?: (operation: Operation, asset: AssetConfig) => Promise<RedemptionMatch>;
  /**
   * Confirms an external payout receipt before settlement. Wired whenever the
   * EVM chain client exists; without it a recorded hash cannot retire supply.
   */
  verifyPayout?: PayoutVerifier;
  /**
   * Exact settlement check: the matched outpoint must equal the stored
   * `(txHash, logIndex)`. `runPass` must use this, not the intake check — a
   * different matching output in the same transaction would otherwise pass.
   */
  verifyRedemptionExact?: (operation: Operation, asset: AssetConfig) => Promise<boolean>;
  /** Confirms an `unwrap` L1 payout to the user's account. */
  verifyL1Payout?: (operation: Operation, asset: AssetConfig) => Promise<boolean>;
  /** Master operator switch for bridge work (BRIDGE_LIVE + any adapter). */
  bridgeEnabled: boolean;
  /** True when a wrap (L1 BIG -> ERC-20) can be minted. */
  wrapEnabled: boolean;
  /** True when L1 payouts for unwrap are possible (L1 signer configured). */
  unwrapEnabled: boolean;
  /** True when the direct BIG sale and its L1 payout verifier are enabled. */
  bigSaleEnabled?: boolean;
  /** Execution asset list (public assets plus the internal BIG-sale asset). */
  executionAssets?: AssetConfig[];
  /** Read-only on-chain/ledger probes for `/bridge/status` and `/health`. */
  bridgeProbe?: BridgeProbe;
  /** Probe cache window shared by `/bridge/status`, `/health` and `/metrics`. */
  bridgeProbeTtlMs?: number;
  /** Mint/deposit work may be executed (signing configured and enabled). */
  mintingEnabled: boolean;
  /** Treasury release is wired (withdrawal/redeem may be executed). */
  releaseEnabled: boolean;
  /** Claim age after which abandoned `processing` rows are recovered. */
  staleClaimMs: number;
  /** Time a pass may spend scanning before settlement gets its turn. */
  scanBudgetMs: number;
  close: () => Promise<void>;
}

function missing(reason: string) {
  const fail = async (): Promise<never> => {
    throw new Error(`minting unavailable: ${reason}`);
  };
  return { issue: fail, pay: fail };
}

export function buildPipeline(options: CliOptions, wallet?: WalletLike): Pipeline {
  const store: Store = options.databaseUrl ? new PgStore(options.databaseUrl) : new MemoryStore();
  // A read-only wallet is enough to verify a redemption's L1 return, so `serve`
  // can verify even when minting runs through an HSM/MPC command. Only
  // `L1_SIGNER=local` may use the same wallet to sign a mint.
  const verificationWallet = wallet ?? (options.l1Url && options.issuerKey
    ? createBigtAiWallet({
      url: options.l1Url,
      network: options.network,
      issuerKeyHex: options.issuerKey,
    })
    : undefined);
  const walletLike = options.l1Signer === 'local' ? verificationWallet : undefined;

  // Direct BIG-sale operations use an internal asset id so the sale does not
  // appear as a deposit/issuance asset in `/assets`. The row must exist for the
  // operations FK and the L1 minter needs l1TokenId `bc`.
  const executionAssets = options.bigSale.enabled
    ? withBigSaleAsset(options.assets, options.bigSale)
    : options.assets;
  const deposits = options.ethRpcUrl
    ? new EvmChainClient({
      rpcUrl: options.ethRpcUrl,
      assets: options.assets,
      // Per-user addresses are the attribution key; an empty list keeps the
      // shared `custodyAddress` path, which has no attributable owner for an
      // ERC-20 transfer (no memo) and therefore credits nobody — fail closed
      // rather than minting to the sender's 0x address, which L1 cannot pay.
      depositAddresses: async (asset) => (await store.listDepositAddresses(asset.assetId))
        .map((entry) => ({ address: entry.address, account: entry.account })),
      mapAccount: () => undefined,
      timeoutMs: options.ethRpcTimeoutMs,
    })
    : undefined;
  const verifyDeposit = composeDepositVerifier(
    deposits ? (op, asset) => deposits.verifyDeposit(op, asset) : undefined,
    store,
  );
  // Redemptions are intent-driven now: a bare L1 transfer to the issuer has no
  // destination, so scanning it would only create releases that must fail and
  // would consume the chain reference a signed intent needs. `BigtAiRedemptionSource`
  // stays available for diagnostics but is not part of the live pipeline.
  // Verification reads public outputs, so it works with an HSM/MPC mint signer
  // that keeps the private key out of this process.
  const redemptionAddresses = options.assets
    .filter((asset) => asset.enabled && asset.redemptionAddress)
    .map((asset) => asset.redemptionAddress as string);
  // Prefer the keyless history source even when a local signing wallet exists:
  // `WalletLike.tokenOutputs` lists spendable candidates only, and the custody
  // account spends wrap funding when it pays an unwrap.
  const historyNeeded = redemptionAddresses.length > 0 || options.bigSale.enabled;
  const historyOutputs: OutputsSource | undefined = options.l1Url && historyNeeded
    ? new NodeOutputsSource({
      url: options.l1Url,
      addresses: redemptionAddresses,
      ...(redemptionAddresses.length === 0 ? { allowEmptyAddresses: true } : {}),
    })
    : undefined;
  const outputs: OutputsSource | undefined = historyOutputs ?? verificationWallet;
  const verifier = outputs ? new BigtAiRedemptionVerifier(outputs, executionAssets) : undefined;
  // An address-indexed **history** read is needed to verify an unwrap/direct-buy
  // payout to a user's own L1 account (spent outputs still prove the payment).
  // The node's public `/getOutputsHistory` is keyless, so this works with an
  // HSM minter too.
  const nodeOutputs = historyOutputs;
  const l1PayoutVerifier = nodeOutputs
    ? new BigtAiL1PayoutVerifier(nodeOutputs, executionAssets)
    : undefined;
  // A command-mode signer is configured independently of the live switch, so
  // the switch must be checked here: without it an unattended worker would sign
  // against a real policy while `ALLOW_LIVE_L1=0` says "report only". The local
  // mode also needs an actual wallet (L1_URL + L1_ISSUER_KEY); without one the
  // minter is the refusing adapter and claiming mint work would only fail it.
  const canSign = options.l1Signer === 'command'
    ? !!options.l1MintCommand
    : options.l1Signer === 'local' ? !!walletLike : false;
  const mintingEnabled = options.live && canSign;
  const releaseEnabled = options.treasuryLive && !!options.treasuryCommand;
  // The two directions have different signers, so they are ready separately:
  // wrap needs the treasury mint adapter and the L1 funding verifier; unwrap
  // needs the L1 payout signer and the address-indexed payout verifier. A
  // single flag made `/assets` advertise unwrap while the worker could never pay.
  const wrapEnabled = options.bridgeLive && releaseEnabled && !!deposits
    && !!verifier && !!nodeOutputs;
  const unwrapEnabled = options.bridgeLive && mintingEnabled && !!deposits && !!l1PayoutVerifier;
  const bridgeEnabled = wrapEnabled || unwrapEnabled;
  const bigSaleEnabled = options.bigSale.enabled && mintingEnabled && !!l1PayoutVerifier;
  const bridgeProbeTtlMs = Math.max(0, Number(process.env.BRIDGE_PROBE_TTL_MS ?? '') || 15_000);
  const bridgeProbe: BridgeProbe | undefined = deposits && nodeOutputs
    ? {
      totalSupply: (asset) => deposits.totalSupply(asset),
      supplyCap: (asset) => deposits.cap(asset),
      custodyBalance: async (asset) => {
        if (!asset.bridge) throw new Error(`asset ${asset.assetId} is not a bridge asset`);
        const outputsFor = nodeOutputs.outputsFor;
        if (!outputsFor) throw new Error('address-indexed outputs source is not available');
        const rows = await outputsFor.call(nodeOutputs, asset.bridge.l1CustodyAddress, asset.l1TokenId ?? 'bc');
        // History includes spent/spend-pending rows: they prove a past funding
        // payment but cannot be paid out again.
        return liquidCustodyRaw(rows, asset.bridge.l1CustodyAddress);
      },
      // Unwraps leave the ERC-20 in the per-user deposit addresses (no burn),
      // so on-chain totalSupply no longer equals the ledger supply. Count only
      // recorded unwrap deposits: a wrap mint to one of these addresses is
      // supply, and a `balanceOf` scan would hide a minter over-mint.
      erc20Custody: (asset) => store.sumBridgeUnwraps(asset.assetId),
    }
    : undefined;

  return {
    store,
    assets: options.assets,
    executionAssets,
    ...(deposits
      ? { chain: composeChainClient(deposits, { redemptions: async () => [] }) }
      : {}),
    minter: options.l1Signer === 'command' && options.l1MintCommand
      ? new CommandL1Minter(options.l1MintCommand, execCommandRunner(options.signerTimeoutMs))
      : walletLike
        ? new BigtAiL1Minter({ wallet: walletLike, assets: executionAssets, live: options.live, signerTimeoutMs: options.signerTimeoutMs })
        : missing('set L1_URL + L1_ISSUER_KEY or L1_MINT_COMMAND'),
    treasury: releaseEnabled && options.treasuryCommand
      ? new CommandTreasury(options.treasuryCommand, execCommandRunner(options.signerTimeoutMs))
      : new RefusingTreasury(),
    verifyDeposit,
    ...(deposits ? { verifyPayout: (op, asset) => deposits.verifyPayout(op, asset) } : {}),
    ...(verifier ? { verifyRedemption: (op, asset) => verifier.check(op, asset) } : {}),
    ...(verifier ? { verifyRedemptionExact: (op, asset) => verifier.verify(op, asset) } : {}),
    ...(l1PayoutVerifier ? { verifyL1Payout: (op, asset) => l1PayoutVerifier.verify(op, asset) } : {}),
    bridgeEnabled,
    wrapEnabled,
    unwrapEnabled,
    bigSaleEnabled,
    ...(bridgeProbe ? { bridgeProbe } : {}),
    bridgeProbeTtlMs,
    mintingEnabled,
    releaseEnabled,
    staleClaimMs: options.staleClaimMs,
    scanBudgetMs: options.scanBudgetMs,
    fromBlock: options.fromBlock,
    live: options.live,
    close: async () => {
      if (store instanceof PgStore) await store.close();
    },
  };
}

export interface PassSummary {
  unresolvedFailures: number;
  /** Set when the deposit scan failed; settlement in the same pass still runs. */
  scanError?: string;
  /** The scan hit its time budget; the cursor advanced only over done windows. */
  scanBudgetExceeded?: boolean;
  /**
   * The finalized-head read itself timed out against the pass budget, so no
   * block window was scanned. Settling independent payouts still runs, but this
   * pass made no scan progress and must not be reported healthy.
   */
  scanHeadTimeout?: boolean;
  deposits: { recorded: number; skipped: number; deferred: number } | null;
  redemptions: { recorded: number; skipped: number; deferred: number } | null;
  recovered: { released: number; flagged: number };
  executed: { completed: number; failed: number; skipped: number } | null;
  attestations: number;
  breaches: number;
}

/** What the worker reports to its healthcheck, and why it is unhealthy. */
export interface LoopHealth {
  ok: boolean;
  /** First observation during this process of a nonzero durable failure count. */
  unresolvedSince: string | null;
  failed: number | null;
  breaches: number;
  scanError?: string;
  /** The pass could not read the finalized head within its scan budget. */
  scanHeadTimeout?: boolean;
}

/**
 * Worker health is not just "the pass returned". A broken signer or a failing
 * RPC fails operations without throwing, so a pass can be green in the logs
 * while value never moves. Count unresolved ledger rows, even after a restart.
 */
export function nextLoopHealth(
  previous: LoopHealth,
  summary: PassSummary,
  at: string,
): LoopHealth {
  const failed = summary.unresolvedFailures;
  const unresolvedSince = failed > 0 ? previous.unresolvedSince ?? at : null;
  return {
    ok: unresolvedSince === null && !summary.executed?.failed && summary.breaches === 0
      && !summary.scanError && !summary.scanHeadTimeout,
    unresolvedSince,
    failed,
    breaches: summary.breaches,
    ...(summary.scanError ? { scanError: summary.scanError } : {}),
    ...(summary.scanHeadTimeout ? { scanHeadTimeout: true } : {}),
  };
}

export async function runPass(pipeline: Pipeline): Promise<PassSummary> {
  const summary: PassSummary = {
    deposits: null, redemptions: null,
    recovered: { released: 0, flagged: 0 },
    executed: null, attestations: 0, breaches: 0, unresolvedFailures: 0,
  };
  if (pipeline.chain) {
    // A scanner outage must not stop settlement: a payout whose hash is already
    // recorded only needs its ledger write. The failure is reported through
    // `scanError` (and the heartbeat) instead of aborting the pass.
    try {
      // Catch up to the finalized head instead of re-reading one fixed window:
      // the cursor is only advanced after a window's deposits are committed, so a
      // restart resumes and a failed window is retried (idempotently).
      const chain = pipeline.chain;
      const window = chain.depositWindow ?? 2000;
      const cursorChain = 'ethereum';
      const cursor = await pipeline.store.getScanCursor(cursorChain);
      let from = cursor ?? pipeline.fromBlock;
      // Bound how long scanning may hold up settlement: a slow (but not failing)
      // provider must not delay a recorded payout for the whole backfill. The
      // clock starts before the head read, and the deadline is forwarded into
      // the head and every batched request so no single step outlives the budget.
      const scanDeadline = Date.now() + pipeline.scanBudgetMs;
      summary.deposits = { recorded: 0, skipped: 0, deferred: 0 };
      let truncated = false;
      let head: number | undefined;
      try {
        head = await chain.finalizedBlock(cursorChain, scanDeadline);
      } catch (error) {
        if (error instanceof ScanBudgetExceededError) {
          truncated = true;
          // The head read never returned: unlike a productive mid-window yield,
          // this pass scanned no block at all, so it must be visible as such.
          summary.scanHeadTimeout = true;
        } else {
          throw error;
        }
      }
      // A previous pass may have stopped inside the window; resume at the next
      // batch instead of restarting at the first address (which could never fit).
      let progress = await pipeline.store.getScanProgress(cursorChain);
      if (head !== undefined) {
        for (let windows = 0; from <= head && windows < 200; windows += 1) {
          if (Date.now() > scanDeadline) {
            truncated = true;
            break;
          }
          // Finish the exact range whose early batches were committed. Widening
          // its upper bound as the head moves would invalidate the checkpoint
          // on every pass (or skip the new blocks for those early batches).
          const resume = progress?.windowFrom === from ? progress : undefined;
          if (resume && resume.windowTo > head) break; // a lagging RPC replica
          const to = resume?.windowTo ?? Math.min(head, from + window - 1);
          const startBatch = resume?.nextBatch ?? 0;
          let result;
          try {
            result = await scanDeposits({
              store: pipeline.store,
              client: chain,
              assets: pipeline.assets,
              now: () => new Date().toISOString(),
              newId: () => `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
              // One snapshot per window: a lagging replica on a second call must not
              // defer a deposit of a window whose cursor is about to advance past it.
              finalizedBlock: head,
              deadline: scanDeadline,
              startBatch,
              planFingerprint: resume?.planFingerprint,
              plan: resume?.plan,
              // Persist the fixed plan and the index it actually resumes from
              // before the first batch, so a new address allocated between
              // passes cannot shift this window's indexes and a crash right
              // after this write cannot trust a stale index with a new plan.
              onPlan: async (plan, planFingerprint, restartBatch) => {
                await pipeline.store.putScanProgress(cursorChain, {
                  windowFrom: from,
                  windowTo: to,
                  nextBatch: restartBatch ?? startBatch,
                  plan,
                  ...(planFingerprint ? { planFingerprint } : {}),
                });
              },
              // Observations are recorded before this runs, so the checkpoint can
              // never skip a batch whose deposits were not persisted. The
              // fingerprint makes the index meaningless if the watch plan changed.
              onBatch: async (nextBatch, planFingerprint) => {
                const fingerprint = planFingerprint ?? resume?.planFingerprint;
                await pipeline.store.putScanProgress(cursorChain, {
                  windowFrom: from,
                  windowTo: to,
                  nextBatch,
                  ...(fingerprint ? { planFingerprint: fingerprint } : {}),
                });
              },
            }, from, to);
          } catch (error) {
            if (error instanceof ScanBudgetExceededError) {
              // Stopped mid-window: keep the per-batch progress (already durable),
              // do not advance the block cursor, and let settlement run now.
              if (error.partial) {
                summary.deposits.recorded += error.partial.recorded;
                summary.deposits.skipped += error.partial.skipped;
                summary.deposits.deferred += error.partial.deferred;
              }
              truncated = true;
              break;
            }
            // A real scanner error discards this pass's partial result, so the
            // whole window must be retried rather than resumed past it.
            await pipeline.store.clearScanProgress(cursorChain);
            throw error;
          }
          summary.deposits.recorded += result.recorded;
          summary.deposits.skipped += result.skipped;
          summary.deposits.deferred += result.deferred;
          // A window with deferred work is replayed next pass instead of skipped,
          // so any intra-window checkpoint must not let us skip it.
          if (result.deferred > 0) {
            await pipeline.store.clearScanProgress(cursorChain);
            progress = undefined;
            break;
          }
          await pipeline.store.putScanCursor(cursorChain, to + 1);
          await pipeline.store.clearScanProgress(cursorChain);
          progress = undefined;
          from = to + 1;
        }
      }
      if (truncated) {
        summary.scanBudgetExceeded = true;
        console.warn('[asset-issuer] scan budget exhausted; settlement runs and the scan resumes next pass');
      }
      summary.redemptions = await scanRedemptions({
        store: pipeline.store,
        client: chain,
        assets: pipeline.assets,
        now: () => new Date().toISOString(),
        newId: () => `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      }, pipeline.fromBlock);
    } catch (error) {
      summary.scanError = error instanceof Error ? error.message : String(error);
      console.error('[asset-issuer] deposit scan failed', summary.scanError);
    }
  }
  // A killed worker (deploy, OOM, node restart) leaves its claimed rows in
  // `processing`; nothing else moves them, so the batch would never run again.
  const staleBefore = new Date(Date.now() - pipeline.staleClaimMs).toISOString();
  summary.recovered = await pipeline.store.recoverStaleClaims(
    staleBefore,
    new Date().toISOString(),
  );
  summary.executed = await runOnce({
    store: pipeline.store,
    assets: pipeline.executionAssets ?? pipeline.assets,
    l1: pipeline.minter,
    treasury: pipeline.treasury,
    now: () => new Date().toISOString(),
    mintingEnabled: pipeline.mintingEnabled,
    releaseEnabled: pipeline.releaseEnabled,
    bridgeEnabled: pipeline.bridgeEnabled,
    wrapEnabled: pipeline.wrapEnabled,
    unwrapEnabled: pipeline.unwrapEnabled,
    bigSaleEnabled: pipeline.bigSaleEnabled === true,
    ...(pipeline.bridgeProbe
      ? {
        externalSupply: (asset: AssetConfig) => pipeline.bridgeProbe!.totalSupply(asset),
        ...(pipeline.bridgeProbe.supplyCap
          ? { contractCap: (asset: AssetConfig) => pipeline.bridgeProbe!.supplyCap!(asset) }
          : {}),
      }
      : {}),
    // The scanner just failed or could not read the finalized head: its RPC is
    // also what re-verifies a deposit or unwrap, so leave unverified rows queued
    // rather than failing them for the outage.
    deferDeposits: !!summary.scanError || !!summary.scanHeadTimeout,
    ...(pipeline.verifyDeposit ? { verifyDeposit: pipeline.verifyDeposit } : {}),
    ...(pipeline.verifyPayout ? { verifyPayout: pipeline.verifyPayout } : {}),
    ...(pipeline.verifyL1Payout ? { verifyL1Payout: pipeline.verifyL1Payout } : {}),
    // Releases require the exact outpoint verifier. The status-only intake
    // check is not a settlement check; if the exact verifier is absent the
    // executor fails closed instead of falling back to it.
    ...(pipeline.verifyRedemptionExact
      ? { verifyRedemption: pipeline.verifyRedemptionExact }
      : {}),
  });
  summary.attestations = (await publishAttestations({
    store: pipeline.store,
    publisher: { publish: async () => { /* publication target lands with the chain adapter */ } },
    now: () => new Date().toISOString(),
  })).length;
  summary.breaches = reconcile(await pipeline.store.listReserves()).length;
  summary.unresolvedFailures = await pipeline.store.unresolvedFailures();
  return summary;
}

/**
 * A one-shot pass must fail its process when the outcome needs attention, so a
 * cron wrapper notices. `loop` keeps running and reports the same verdict
 * through its heartbeat instead.
 */
export function passNeedsAttention(summary: PassSummary): boolean {
  return Boolean(summary.scanError)
    || summary.scanHeadTimeout === true
    || summary.breaches > 0
    || (summary.executed?.failed ?? 0) > 0
    || summary.unresolvedFailures > 0;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCli(argv);
  const pipeline = buildPipeline(options);
  try {
    if (options.command === 'refund') {
      const id = options.refundOperationId;
      if (!id) throw new Error('refund requires an operation id: `cli.js refund <operationId>` or REFUND_OPERATION_ID');
      const existing = await pipeline.store.getOperation(id);
      if (!existing) throw new Error(`unknown operation ${id}`);
      if (existing.kind !== 'unwrap') {
        throw new Error(`only an unwrap can be refunded (operation ${id} is ${existing.kind})`);
      }
      const refunded = await pipeline.store.refundOperation(id, new Date().toISOString());
      if (!refunded) {
        throw new Error(
          `operation ${id} cannot be refunded: only an unclaimed pending/failed unwrap `
            + 'with no recorded or attempted payout is refundable',
        );
      }
      console.log(JSON.stringify(refunded, null, 2));
      return;
    }
    if (options.command === 'health') {
      const breaches = reconcile(await pipeline.store.listReserves());
      console.log(JSON.stringify({ ok: breaches.length === 0, breaches }, null, 2));
      process.exitCode = breaches.length === 0 ? 0 : 1;
      return;
    }
    if (options.command === 'sweep') {
      if (!options.ethRpcUrl) throw new Error('ETH_RPC_URL is required for sweep');
      let signer: SweepSigner | undefined;
      if (options.sweep.live) {
        if (options.sweep.signCommand) {
          signer = new CommandSweepSigner(
            options.sweep.signCommand,
            execCommandRunner(options.signerTimeoutMs),
          );
        } else if (options.sweep.xprv) {
          signer = new LocalSweepSigner(options.sweep.xprv, options.sweep.xprvPath);
        }
      }
      const result = await runSweep({
        store: pipeline.store,
        assets: pipeline.assets,
        rpcUrl: options.ethRpcUrl,
        minTokenRaw: options.sweep.minTokenRaw,
        nativeReserveWei: options.sweep.nativeReserveWei,
        gasLimit: options.sweep.gasLimit,
        live: options.sweep.live,
        ...(signer ? { signer } : {}),
        ...(options.sweep.assetId ? { assetId: options.sweep.assetId } : {}),
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (options.command === 'serve') {
      const auth = authFromEnv(process.env);
      assertAuthAllowsNetwork(auth, options.network);
      buildServer({
        store: pipeline.store,
        assets: pipeline.assets,
        ...(process.env.DEPOSIT_XPUB ? { depositXpub: process.env.DEPOSIT_XPUB } : {}),
        ...(process.env.DEPOSIT_XPUB_PATH ? { depositXpubPath: process.env.DEPOSIT_XPUB_PATH } : {}),
        ...(process.env.DEPOSIT_ASSET_ID ? { defaultDepositAssetId: process.env.DEPOSIT_ASSET_ID } : {}),
        ...(options.mintToken ? { mintToken: options.mintToken } : {}),
        ...(pipeline.verifyRedemption ? { verifyRedemption: pipeline.verifyRedemption } : {}),
        redemptionReady: pipeline.releaseEnabled,
        bridgeWrapReady: pipeline.wrapEnabled,
        bridgeUnwrapReady: pipeline.unwrapEnabled,
        ...(pipeline.bridgeProbe ? { bridgeProbe: pipeline.bridgeProbe } : {}),
        ...(pipeline.bridgeProbeTtlMs !== undefined ? { bridgeProbeTtlMs: pipeline.bridgeProbeTtlMs } : {}),
        network: options.network,
        auth,
      }).listen({
        port: Number(process.env.PORT ?? 8090), host: '0.0.0.0',
      });
      return;
    }
    if (options.command === 'attest') {
      const published = await publishAttestations({
        store: pipeline.store,
        publisher: { publish: async () => {} },
        now: () => new Date().toISOString(),
      });
      console.log(JSON.stringify({ attestations: published.length }));
      return;
    }
    if (options.command === 'loop') {
      console.log(`[asset-issuer] loop every ${options.intervalMs} ms (live=${options.live})`);
      let running = false;
      let health: LoopHealth = { ok: true, unresolvedSince: null, failed: 0, breaches: 0 };
      const tick = async () => {
        // Serialize passes: a slow backfill or a hanging signer must not stack
        // concurrent passes over the same rows.
        if (running) {
          console.warn('[asset-issuer] previous pass still running; skipping this tick');
          return;
        }
        running = true;
        let summary: PassSummary | null = null;
        try {
          summary = await runPass(pipeline);
          console.log(JSON.stringify(summary));
        } catch (error) {
          console.error('[asset-issuer] pass failed', error instanceof Error ? error.message : error);
        } finally {
          running = false;
          const at = new Date().toISOString();
          if (summary) health = nextLoopHealth(health, summary, at);
          else health = { ...health, ok: false, failed: null };
          if (!health.ok) {
            console.error('[asset-issuer] worker unhealthy', JSON.stringify(health));
          }
          // Heartbeat: a worker has no HTTP port, so a stalled loop would be
          // invisible to `docker ps`. It carries the health verdict — a worker
          // whose signer is failing is alive but not settling, and the compose
          // healthcheck reads `ok`, not just the file's age.
          if (options.heartbeatFile) {
            try {
              await writeFile(options.heartbeatFile, JSON.stringify({ at, ...health }));
            } catch (error) {
              console.error('[asset-issuer] heartbeat write failed',
                error instanceof Error ? error.message : error);
            }
          }
        }
      };
      await tick();
      setInterval(() => { void tick(); }, options.intervalMs);
      return;
    }
    const summary = await runPass(pipeline);
    console.log(JSON.stringify(summary, null, 2));
    if (passNeedsAttention(summary)) {
      // Settled what it could, but the pass is not healthy: make `once` fail so
      // cron/monitoring does not treat an outage as success.
      console.error('[asset-issuer] pass finished unhealthy');
      process.exitCode = 1;
    }
  } finally {
    if (options.command !== 'loop' && options.command !== 'serve') await pipeline.close();
  }
}

// CLI mode only; importing this module must not run a pass.
// (`import.meta` is avoided on purpose: some tooling loads this through CJS.)
const invokedDirectly = (process.argv[1] || '').replace(/\\/g, '/').endsWith('/cli.js')
  || (process.argv[1] || '').replace(/\\/g, '/').endsWith('/cli.ts');
if (invokedDirectly) {
  main().catch((error) => {
    console.error('[asset-issuer]', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
