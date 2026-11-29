import { describe, expect, it, vi } from 'vitest';
import {
  buildPipeline, nextLoopHealth, parseCli, passNeedsAttention, runPass,
  type LoopHealth, type PassSummary, type Pipeline,
} from '../src/cli.js';
import { DEFAULT_ASSETS, type AssetConfig } from '../src/config.js';
import { EvmChainClient, TRANSFER_TOPIC, padAddress } from '../src/chain.evm.js';
import { MemoryStore } from '../src/store.js';
import type { ChainClient } from '../src/watcher.js';
import { ScanBudgetExceededError } from '../src/watcher.js';

describe('cli parsing', () => {
  it('defaults to one pass on Test with the default assets', () => {
    const options = parseCli([], {});
    expect(options.command).toBe('once');
    expect(options.network).toBe('Test');
    expect(options.fromBlock).toBe(0);
    expect(options.intervalMs).toBe(60000);
    expect(options.live).toBe(false);
    expect(options.staleClaimMs).toBe(600_000);
    expect(options.assets.map((a) => a.assetId)).toEqual(['hkd', 'usd', 'gold', 'eth']);
  });

  it('reads the adapters and the live switch', () => {
    const options = parseCli(['loop'], {
      ETH_RPC_URL: 'https://rpc.example',
      L1_URL: 'https://ordereu1.bigt-ai.org',
      L1_ISSUER_KEY: 'abcd',
      ALLOW_LIVE_L1: '1',
      FROM_BLOCK: '42',
      INTERVAL_MS: '5000',
      DATABASE_URL: 'postgres://x',
      NETWORK: 'Mainnet',
    });
    expect(options).toMatchObject({
      command: 'loop',
      fromBlock: 42,
      intervalMs: 5000,
      live: true,
      network: 'Mainnet',
      ethRpcUrl: 'https://rpc.example',
      l1Url: 'https://ordereu1.bigt-ai.org',
      databaseUrl: 'postgres://x',
    });
  });

  it('refuses an unknown command', () => {
    expect(() => parseCli(['frobnicate'], {})).toThrow(/unknown command/);
  });

  it('parses a refund target from argv or the environment', () => {
    expect(parseCli(['refund', 'op-123'], {}).refundOperationId).toBe('op-123');
    expect(parseCli(['refund'], { REFUND_OPERATION_ID: ' op-456 ' }).refundOperationId).toBe('op-456');
    // Other commands do not carry a refund target.
    expect(parseCli(['once'], { REFUND_OPERATION_ID: 'op-789' }).refundOperationId).toBeUndefined();
  });

  it('refuses Mainnet without a database', () => {
    expect(() => parseCli(['once'], { NETWORK: 'Mainnet' })).toThrow(/DATABASE_URL/);
  });

  it('refuses an unknown network instead of treating it as Test', () => {
    expect(() => parseCli(['once'], { NETWORK: 'Production' })).toThrow(/NETWORK must be/);
  });

  it('parses sweep settings and defaults to a dry plan', () => {
    const options = parseCli(['sweep'], {
      SWEEP_MIN_RAW: '20000000',
      SWEEP_GAS_LIMIT: '70000',
      SWEEP_NATIVE_RESERVE_WEI: '1000',
      DEPOSIT_XPRV: 'xprv-test',
      DEPOSIT_XPRV_PATH: '0',
      SWEEP_ASSET_ID: 'usdt',
    });
    expect(options.sweep).toMatchObject({
      live: false,
      minTokenRaw: 20_000_000n,
      gasLimit: 70_000n,
      nativeReserveWei: 1_000n,
      xprv: 'xprv-test',
      xprvPath: '0',
      assetId: 'usdt',
    });
  });

  it('requires smallest units for sweep thresholds', () => {
    expect(() => parseCli(['sweep'], { SWEEP_MIN_RAW: '1.5' })).toThrow(/SWEEP_MIN_RAW/);
  });

  it('selects external HSM/MPC commands without a local key', () => {
    const options = parseCli(['loop'], {
      L1_SIGNER: 'command',
      L1_MINT_COMMAND: '/usr/local/bin/l1-mint',
      TREASURY_RELEASE_COMMAND: '/usr/local/bin/treasury-release',
      ALLOW_LIVE_TREASURY: '1',
      SWEEP_SIGN_COMMAND: '/usr/local/bin/sweep-sign',
      SIGNER_TIMEOUT_MS: '15000',
    });
    expect(options).toMatchObject({
      l1Signer: 'command',
      l1MintCommand: '/usr/local/bin/l1-mint',
      treasuryCommand: '/usr/local/bin/treasury-release',
      treasuryLive: true,
      signerTimeoutMs: 15_000,
    });
    expect(options.sweep.signCommand).toBe('/usr/local/bin/sweep-sign');
  });

  it('refuses command mode without a command', () => {
    expect(() => parseCli(['loop'], { L1_SIGNER: 'command' })).toThrow(/L1_MINT_COMMAND/);
    expect(() => parseCli(['loop'], { L1_SIGNER: 'nope' })).toThrow(/L1_SIGNER/);
  });
});

describe('pipeline readiness', () => {
  it('never signs or releases unless the deployment enables it', () => {
    // A command signer is configured independently of ALLOW_LIVE_L1: an
    // unattended worker must not call it in report-only mode.
    const pipeline = buildPipeline(parseCli(['loop'], {
      L1_SIGNER: 'command',
      L1_MINT_COMMAND: '/usr/local/bin/l1-mint',
      L1_URL: 'https://l1.example',
      TREASURY_RELEASE_COMMAND: '/usr/local/bin/treasury-release',
      // ALLOW_LIVE_L1 / ALLOW_LIVE_TREASURY intentionally unset
    }));
    expect(pipeline.mintingEnabled).toBe(false);
    expect(pipeline.releaseEnabled).toBe(false);
  });

  it('enables each leg only with its own live switch', () => {
    const pipeline = buildPipeline(parseCli(['loop'], {
      L1_SIGNER: 'command',
      L1_MINT_COMMAND: '/usr/local/bin/l1-mint',
      L1_URL: 'https://l1.example',
      ALLOW_LIVE_L1: '1',
      TREASURY_RELEASE_COMMAND: '/usr/local/bin/treasury-release',
      ALLOW_LIVE_TREASURY: '1',
    }));
    expect(pipeline.mintingEnabled).toBe(true);
    expect(pipeline.releaseEnabled).toBe(true);
  });

  it('derives ERC-20 custody from recorded unwraps, not address balances', async () => {
    // A wrap mint can name a per-user address as its destination. Counting that
    // address's `balanceOf` as custody would double-count it and hide a minter
    // over-mint, so the probe uses the ledger's recorded unwrap total.
    const custody = '1FB3WSwtExGLQUmNp4AQF66tAwAQp6igW3';
    const contract = `0x${'11'.repeat(20)}`;
    const pipeline = buildPipeline(parseCli(['once'], {
      ETH_RPC_URL: 'http://rpc.test',
      L1_URL: 'http://l1.test',
      ASSETS_JSON: JSON.stringify([{
        assetId: 'big', symbol: 'BIG', depositKind: 'evm', depositAddressMode: 'per-user',
        contract, l1TokenId: 'bc', redemptionAddress: custody,
        externalDecimals: 6, l1Decimals: 6,
        maxSupplyRaw: '100000000000000000', maxMintRaw: '1000000000000',
        bridge: {
          l1CustodyAddress: custody, chainId: 1,
          minWrapRaw: '1000000', maxWrapRaw: '1000000000000',
          minUnwrapRaw: '1000000', maxUnwrapRaw: '1000000000000',
          l1FeeFloatRaw: '100000000', paused: false,
        },
      }]),
    }));
    const asset = pipeline.assets[0]!;
    await pipeline.store.saveOperation({
      id: 'unwrap-1', kind: 'unwrap', assetId: 'big', account: 'w1',
      amountRaw: '400000', l1AmountRaw: '400000', status: 'pending',
      ref: { chain: 'ethereum', txHash: `0x${'cd'.repeat(32)}`, logIndex: 0 },
      attempts: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(await pipeline.bridgeProbe!.erc20Custody!(asset)).toBe(400_000n);
    await pipeline.close();
  });

  it('does not enable minting in local mode without a wallet', () => {
    // Live switch + `L1_SIGNER=local` but no L1_URL/L1_ISSUER_KEY: the minter is
    // the refusing adapter, so claiming mint work would only fail it.
    const pipeline = buildPipeline(parseCli(['loop'], {
      L1_SIGNER: 'local',
      ALLOW_LIVE_L1: '1',
    }));
    expect(pipeline.mintingEnabled).toBe(false);
  });
});

describe('worker health', () => {
  const pass = (completed: number, failed: number, breaches = 0, unresolvedFailures = failed): PassSummary => ({
    unresolvedFailures,
    deposits: null,
    redemptions: null,
    recovered: { released: 0, flagged: 0 },
    executed: { completed, failed, skipped: 0 },
    attestations: 0,
    breaches,
  });
  const healthy: LoopHealth = { ok: true, unresolvedSince: null, failed: 0, breaches: 0 };

  it('stays unhealthy after a failing pass until a pass settles work', () => {
    const failing = nextLoopHealth(healthy, pass(0, 3), '2026-01-01T00:00:00.000Z');
    expect(failing.ok).toBe(false);
    expect(failing.unresolvedSince).toBe('2026-01-01T00:00:00.000Z');

    // An idle pass proves nothing: it must not clear a signer failure.
    const idle = nextLoopHealth(failing, pass(1, 0, 0, 3), '2026-01-01T00:01:00.000Z');
    expect(idle.ok).toBe(false);
    expect(idle.unresolvedSince).toBe('2026-01-01T00:00:00.000Z');

    // Real progress clears it.
    const progress = nextLoopHealth(idle, pass(1, 0), '2026-01-01T00:02:00.000Z');
    expect(progress.ok).toBe(true);
    expect(progress.unresolvedSince).toBeNull();
  });

  it('reports a solvency breach as unhealthy even when settlement works', () => {
    const breached = nextLoopHealth(healthy, pass(1, 0, 1), '2026-01-01T00:00:00.000Z');
    expect(breached.ok).toBe(false);
    expect(breached.breaches).toBe(1);
  });
});

describe('one pass', () => {
  function pipeline(): Pipeline {
    return {
      store: new MemoryStore(),
      assets: DEFAULT_ASSETS,
      fromBlock: 0,
      live: false,
      minter: {
        issue: async () => { throw new Error('not configured'); },
        pay: async () => { throw new Error('not configured'); },
      },
      treasury: { release: async () => { throw new Error('not configured'); } },
      mintingEnabled: false,
      releaseEnabled: false,
      staleClaimMs: 600_000,
      scanBudgetMs: 60_000,
      close: async () => {},
    };
  }

  it('does nothing (and does not crash) with no chain and no work', async () => {
    const summary = await runPass(pipeline());
    expect(summary).toEqual({
      unresolvedFailures: 0,
      deposits: null,
      redemptions: null,
      recovered: { released: 0, flagged: 0 },
      executed: { completed: 0, failed: 0, skipped: 0 },
      attestations: 0,
      breaches: 0,
    });
  });

  it('recovers a claim abandoned by a dead worker, then executes it', async () => {
    const base = pipeline();
    const store = base.store as MemoryStore;
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    // Claimed by a worker that died before the signer ran: nothing was spent.
    await store.saveOperation({
      id: 'op-stale',
      kind: 'deposit',
      assetId: 'hkd',
      account: 'w1',
      amountRaw: '1000',
      l1AmountRaw: '1000',
      status: 'processing',
      ref: { chain: 'ethereum', txHash: '0xstale', logIndex: 0 },
      attempts: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    });

    const summary = await runPass({
      ...base,
      mintingEnabled: true,
      verifyDeposit: async () => true,
      minter: {
        issue: async () => ({ txHash: '0xissue' }),
        pay: async () => ({ txHash: '0xpay' }),
      },
    });
    expect(summary.recovered).toEqual({ released: 1, flagged: 0 });
    expect(summary.executed?.completed).toBe(1);
    expect((await store.getOperation('op-stale'))?.status).toBe('completed');
  });

  it('flags a stale claim that may already have paid instead of retrying it', async () => {
    const base = pipeline();
    const store = base.store as MemoryStore;
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    const pay = vi.fn(async () => ({ txHash: '0xpay' }));
    await store.saveOperation({
      id: 'op-stale',
      kind: 'deposit',
      assetId: 'hkd',
      account: 'w1',
      amountRaw: '1000',
      l1AmountRaw: '1000',
      status: 'processing',
      ref: { chain: 'ethereum', txHash: '0xstale', logIndex: 0 },
      payoutAttemptedAt: new Date(Date.now() - 3_600_000).toISOString(),
      attempts: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    });

    const summary = await runPass({
      ...base,
      mintingEnabled: true,
      verifyDeposit: async () => true,
      minter: { issue: async () => ({ txHash: '0xissue' }), pay },
    });
    expect(summary.recovered).toEqual({ released: 0, flagged: 1 });
    expect(summary.executed?.completed).toBe(0);
    expect(pay).not.toHaveBeenCalled();
    const flagged = await store.getOperation('op-stale');
    expect(flagged?.status).toBe('failed');
    expect(flagged?.error).toMatch(/reconcile/);
  });

  it('publishes attestations for each reserve on the pass', async () => {    const p = pipeline();
    await p.store.putReserve({ assetId: 'hkd', reserveRaw: 10n, supplyRaw: 10n, dustRaw: 0n });
    const summary = await runPass(p);
    expect(summary.attestations).toBe(1);
    expect(summary.breaches).toBe(0);
    expect((await p.store.latestAttestation('hkd'))?.version).toBe(1);
  });

  it('reports a solvency breach without hiding which asset', async () => {
    const p = pipeline();
    await p.store.putReserve({ assetId: 'usd', reserveRaw: 1n, supplyRaw: 2n, dustRaw: 0n });
    expect((await runPass(p)).breaches).toBe(1);
  });
});

describe('release verification', () => {
  it('uses the exact stored outpoint at settlement, not just a matching transaction', async () => {
    const store = new MemoryStore();
    const release = vi.fn(async () => ({ txHash: '0xrelease' }));
    await store.putReserve({ assetId: 'gold', reserveRaw: 5000n, supplyRaw: 4000n, dustRaw: 0n });
    await store.saveOperation({
      id: 'op1',
      kind: 'redeem',
      assetId: 'gold',
      account: 'w1',
      amountRaw: '2000',
      l1AmountRaw: '2000',
      status: 'pending',
      ref: { chain: 'l1-order', txHash: 'th', logIndex: 1 },
      destination: '0x2222222222222222222222222222222222222222',
      attempts: 0,
      createdAt: 't',
      updatedAt: 't',
    });
    const p: Pipeline = {
      store,
      assets: DEFAULT_ASSETS,
      fromBlock: 0,
      live: false,
      minter: {
        issue: async () => ({ txHash: '0xissue' }),
        pay: async () => ({ txHash: '0xmint' }),
      },
      treasury: { release },
      // Intake sees a matching transaction, but the stored output index differs.
      verifyRedemption: async () => ({ status: 'ok', txHash: 'th', logIndex: 2 }),
      verifyRedemptionExact: async () => false,
      mintingEnabled: true,
      releaseEnabled: true,
      staleClaimMs: 600_000,
      close: async () => {},
    };

    const summary = await runPass(p);
    expect(summary.executed).toEqual({ completed: 0, failed: 1, skipped: 0 });
    expect(release).not.toHaveBeenCalled();
  });
});
describe('deposit scan cursor', () => {
  function chainOf(rows: Array<{ blockNumber: number; txHash: string; externalRaw?: string }>, head: () => number): ChainClient {
    return {
      finalizedBlock: async () => head(),
      deposits: async (from, to) => rows
        .filter((row) => row.blockNumber >= from && row.blockNumber <= (to ?? Number.MAX_SAFE_INTEGER))
        .map((row) => ({
          assetId: 'hkd',
          account: 'w1',
          externalRaw: row.externalRaw ?? '1000000',
          chain: 'ethereum',
          txHash: row.txHash,
          logIndex: 0,
          blockNumber: row.blockNumber,
        })),
      redemptions: async () => [],
      depositWindow: 3,
    };
  }

  function pipelineFor(store: MemoryStore, chain: ChainClient): Pipeline {
    return {
      store,
      assets: DEFAULT_ASSETS,
      chain,
      fromBlock: 0,
      live: false,
      minter: {
        issue: async () => ({ txHash: '0xissue' }),
        pay: async () => ({ txHash: '0xmint' }),
      },
      treasury: { release: async () => ({ txHash: '0xrelease' }) },
      verifyDeposit: async () => true,
      mintingEnabled: true,
      releaseEnabled: true,
      staleClaimMs: 600_000,
      scanBudgetMs: 60_000,
      close: async () => {},
    };
  }

  it('scans forward in windows and resumes from the persisted cursor', async () => {
    const store = new MemoryStore();
    let head = 10;
    const rows = [{ blockNumber: 5, txHash: '0xA1' }];
    const p = pipelineFor(store, chainOf(rows, () => head));

    const first = await runPass(p);
    expect(first.deposits).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
    // Windows 0..2, 3..5, ... 9..10: the cursor is the next unprocessed block.
    expect(await store.getScanCursor('ethereum')).toBe(11);

    const second = await runPass(p);
    expect(second.deposits).toEqual({ recorded: 0, skipped: 0, deferred: 0 });
    expect(await store.getScanCursor('ethereum')).toBe(11);

    head = 20;
    rows.push({ blockNumber: 12, txHash: '0xA2' });
    const third = await runPass(p);
    expect(third.deposits?.recorded).toBe(1);
    expect(await store.getScanCursor('ethereum')).toBe(21);
    expect(await store.findOperationByKey('ethereum:0xa2:0')).toBeDefined();
  });

  it('restarts an old checkpoint at zero when the replacement plan is persisted', async () => {
    // A pre-plan checkpoint stores nextBatch=1 with a fingerprint that no longer
    // matches. The plan write must carry the effective restart index (0); if it
    // wrote the stale 1, an interruption right after the write would skip batch
    // zero forever.
    const store = new MemoryStore();
    await store.putScanProgress('ethereum', {
      windowFrom: 0,
      windowTo: 0,
      nextBatch: 1,
      planFingerprint: 'f'.repeat(64),
    });
    let pass = 0;
    const chain: ChainClient = {
      finalizedBlock: async () => 0,
      deposits: async (_from, _to, options = {}) => {
        if (pass++ === 0) {
          expect(options.startBatch).toBe(1);
          await options.onPlan?.('{"version":1,"units":[]}', 'a'.repeat(64), 0);
          throw new ScanBudgetExceededError();
        }
        // The next pass must trust the plan's own restart index.
        expect(options.startBatch).toBe(0);
        await options.onObservations?.([{
          assetId: 'hkd', account: 'w1', externalRaw: '1000000', chain: 'ethereum',
          txHash: '0xRESTART', logIndex: 0, blockNumber: 0,
        }]);
        await options.onBatch?.(1, 'a'.repeat(64));
        return [];
      },
      redemptions: async () => [],
      depositWindow: 1,
    };
    const p = pipelineFor(store, chain);

    const interrupted = await runPass(p);
    expect(interrupted.scanBudgetExceeded).toBe(true);
    expect(await store.getScanProgress('ethereum')).toMatchObject({
      windowFrom: 0, windowTo: 0, nextBatch: 0, planFingerprint: 'a'.repeat(64),
    });
    expect(await store.getScanCursor('ethereum')).toBeUndefined();

    const resumed = await runPass(p);
    expect(resumed.deposits).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
    expect(await store.findOperationByKey('ethereum:0xrestart:0')).toBeDefined();
    expect(await store.getScanCursor('ethereum')).toBe(1);
  });

  it('records a deposit even when a second finality read lags', async () => {
    const store = new MemoryStore();
    let calls = 0;
    const chain: ChainClient = {
      // A load-balanced endpoint: the first (pass-level) read is current, the
      // per-observation read hits a lagging replica.
      finalizedBlock: async () => (calls++ === 0 ? 10 : 5),
      deposits: async () => [{
        assetId: 'hkd', account: 'w1', externalRaw: '1000000', chain: 'ethereum',
        txHash: '0xLAG', logIndex: 0, blockNumber: 8,
      }],
      redemptions: async () => [],
      depositWindow: 20,
    };
    const summary = await runPass(pipelineFor(store, chain));
    expect(summary.deposits).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
    expect(await store.findOperationByKey('ethereum:0xlag:0')).toBeDefined();
  });

  it('never advances the cursor past an unprocessed window', async () => {    const store = new MemoryStore();
    const chain: ChainClient = {
      finalizedBlock: async () => 10,
      deposits: async () => { throw new Error('rpc down'); },
      redemptions: async () => [],
      depositWindow: 3,
    };
    // A scanner outage no longer aborts the pass: settlement still runs, and the
    // failure is reported instead of thrown.
    const summary = await runPass(pipelineFor(store, chain));
    expect(summary.scanError).toMatch('rpc down');
    expect(await store.getScanCursor('ethereum')).toBeUndefined();
  });

  it('still settles a recorded payout while the scanner is down', async () => {    const store = new MemoryStore();
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation({
      id: 'op-paid',
      kind: 'deposit',
      assetId: 'hkd',
      account: 'w1',
      amountRaw: '1000',
      l1AmountRaw: '1000',
      status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xpaid', logIndex: 0 },
      payoutRef: '0xmint',
      attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const chain: ChainClient = {
      finalizedBlock: async () => { throw new Error('rpc down'); },
      deposits: async () => [],
      redemptions: async () => [],
    };
    const summary = await runPass({ ...pipelineFor(store, chain), mintingEnabled: false });
    expect(summary.scanError).toMatch('rpc down');
    expect(summary.executed?.completed).toBe(1);
    expect((await store.getHolderBalance('hkd', 'w1'))?.availableRaw).toBe(1000n);
    // ...and the outage is still visible to the worker healthcheck.
    const health = nextLoopHealth(
      { ok: true, unresolvedSince: null, failed: 0, breaches: 0 }, summary, '2026-01-01T00:00:00.000Z',
    );
    expect(health.ok).toBe(false);
    expect(health.scanError).toMatch('rpc down');
  });

  it('defers unpaid deposits (but not recorded payouts) during a scan outage', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'hkd', reserveRaw: 5000n, supplyRaw: 0n, dustRaw: 0n });
    const at = '2026-01-01T00:00:00.000Z';
    // An unpaid deposit that depends on the same RPC for verification.
    await store.saveOperation({
      id: 'op-unpaid', kind: 'deposit', assetId: 'hkd', account: 'w2',
      amountRaw: '1000', l1AmountRaw: '1000', status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xunpaid', logIndex: 0 },
      attempts: 0, createdAt: at, updatedAt: at,
    });
    // A payout whose hash is already recorded: ledger-only work.
    await store.saveOperation({
      id: 'op-paid', kind: 'deposit', assetId: 'hkd', account: 'w1',
      amountRaw: '1000', l1AmountRaw: '1000', status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xpaid', logIndex: 0 },
      payoutRef: '0xmint', attempts: 0, createdAt: at, updatedAt: at,
    });
    const chain: ChainClient = {
      finalizedBlock: async () => { throw new Error('rpc down'); },
      deposits: async () => [],
      redemptions: async () => [],
    };
    const summary = await runPass(pipelineFor(store, chain));
    expect(summary.scanError).toMatch('rpc down');
    // The unpaid deposit is excluded at claim time, so nothing is skipped.
    expect(summary.executed).toEqual({ completed: 1, failed: 0, skipped: 0 });
    expect((await store.getOperation('op-unpaid'))?.status).toBe('pending');
    expect((await store.getOperation('op-paid'))?.status).toBe('completed');
  });

  it('bounds scan time so a slow provider cannot starve settlement', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation({
      id: 'op-paid', kind: 'deposit', assetId: 'hkd', account: 'w1',
      amountRaw: '1000', l1AmountRaw: '1000', status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xpaid', logIndex: 0 },
      payoutRef: '0xmint', attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    let windows = 0;
    const chain: ChainClient = {
      // Slow but succeeding: every request is under the per-request deadline, and
      // there are far more windows than a pass could scan.
      finalizedBlock: async () => 1000,
      deposits: async () => {
        windows += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [];
      },
      redemptions: async () => [],
      depositWindow: 10,
    };
    const summary = await runPass({ ...pipelineFor(store, chain), scanBudgetMs: 1 });
    expect(summary.scanBudgetExceeded).toBe(true);
    // Settlement still ran in the same pass.
    expect(summary.executed?.completed).toBe(1);
    expect((await store.getOperation('op-paid'))?.status).toBe('completed');
    expect(windows).toBeLessThan(10);
  });

  it('leaves the cursor alone when a window hits the budget mid-scan and settles anyway', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    // A payout whose hash is recorded only needs the ledger write, so a slow
    // window must yield to it rather than holding the pass open.
    await store.saveOperation({
      id: 'op-paid', kind: 'deposit', assetId: 'hkd', account: 'w1',
      amountRaw: '1000', l1AmountRaw: '1000', status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xpaid', logIndex: 0 },
      payoutRef: '0xmint', attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    let batches = 0;
    let receivedDeadline: number | undefined;
    const chain: ChainClient = {
      finalizedBlock: async () => 100,
      // One window is many sequential batches. Without a propagated deadline this
      // would run 100 * 20 ms before returning; with it, it stops mid-window.
      deposits: async (_from, _to, options) => {
        receivedDeadline = options?.deadline;
        for (let i = 0; i < 100; i += 1) {
          if (options?.deadline !== undefined && Date.now() >= options.deadline) {
            throw new ScanBudgetExceededError();
          }
          batches += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return [];
      },
      redemptions: async () => [],
      depositWindow: 10,
    };

    const summary = await runPass({ ...pipelineFor(store, chain), scanBudgetMs: 35 });

    expect(receivedDeadline).toBeGreaterThan(0);
    expect(summary.scanBudgetExceeded).toBe(true);
    // A budget stop is orderly, not a scanner outage.
    expect(summary.scanError).toBeUndefined();
    expect(batches).toBeGreaterThan(0);
    expect(batches).toBeLessThan(100);
    // The window did not finish, so its cursor must not advance over it.
    expect(await store.getScanCursor('ethereum')).toBeUndefined();
    // Settlement ran in the same pass.
    expect(summary.executed?.completed).toBe(1);
    expect((await store.getOperation('op-paid'))?.status).toBe('completed');
  });

  it('resumes inside a window and eventually credits a later batch across passes', async () => {
    // A window that never fits the budget must still make progress: the batch
    // checkpoint survives the truncated pass, so the next pass reaches batch 3.
    const store = new MemoryStore();
    const contract = `0x${'c'.repeat(40)}`;
    const exchange = `0x${'e'.repeat(40)}`;
    const addresses = [1, 2, 3].map((n) => ({
      address: `0x${n.toString(16).padStart(40, '0')}`,
      account: `w${n}`,
    }));
    const asset: AssetConfig = {
      assetId: 'hkd', symbol: 'HKD', depositKind: 'evm', depositAddressMode: 'per-user',
      contract, externalDecimals: 6, l1Decimals: 6,
      maxSupplyRaw: 10n ** 18n, maxMintRaw: 10n ** 12n, enabled: true,
    };
    const depositTx = `0x${'cd'.repeat(32)}`;
    let head = 31;
    const depositLog = {
      address: contract,
      topics: [TRANSFER_TOPIC, padAddress(exchange), padAddress(addresses[2]!.address)],
      data: `0x${1_000_000n.toString(16).padStart(64, '0')}`,
      blockNumber: '0x1f',
      transactionHash: depositTx,
      logIndex: '0x0',
    };

    let clock = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const chain = new EvmChainClient({
        rpcUrl: 'http://rpc.test',
        assets: [asset],
        addressBatch: 1,
        timeoutMs: 10_000,
        depositAddresses: async () => addresses,
        fetchImpl: (async (_url: string, init: { body?: string }) => {
          const body = JSON.parse(init.body ?? '{}') as {
            method: string;
            params: Array<{ topics?: unknown[]; fromBlock?: string }>;
          };
          if (body.method === 'eth_getBlockByNumber') {
            return { ok: true, json: async () => ({ result: { number: `0x${head.toString(16)}` } }) };
          }
          // Every eth_getLogs batch costs 10 ms of the fake pass clock.
          clock += 10;
          const topic = body.params[0]?.topics?.[2];
          const watched = Array.isArray(topic) ? topic : [topic];
          const hasThird = watched.includes(padAddress(addresses[2]!.address));
          const inWindow = Number(body.params[0]?.fromBlock) <= 31;
          return { ok: true, json: async () => ({ result: hasThird && inWindow ? [depositLog] : [] }) };
        }) as unknown as typeof fetch,
      });
      const p: Pipeline = {
        store,
        assets: [asset],
        chain,
        fromBlock: 0,
        live: false,
        minter: {
          issue: async () => ({ txHash: '0xissue' }),
          pay: async () => ({ txHash: '0xmint' }),
        },
        treasury: { release: async () => ({ txHash: '0xrelease' }) },
        verifyDeposit: async () => true,
        mintingEnabled: true,
        releaseEnabled: false,
        staleClaimMs: 600_000,
        scanBudgetMs: 15,
        close: async () => {},
      };

      // Pass 1 fits batches 1 and 2, then stops before batch 3.
      clock = 0;
      const first = await runPass(p);
      expect(first.scanBudgetExceeded).toBe(true);
      expect(first.deposits).toEqual({ recorded: 0, skipped: 0, deferred: 0 });
      expect(await store.getScanCursor('ethereum')).toBeUndefined();
      expect(await store.getScanProgress('ethereum'))
        .toMatchObject({ windowFrom: 0, windowTo: 31, nextBatch: 2 });
      expect((await store.getScanProgress('ethereum'))?.planFingerprint).toMatch(/^[0-9a-f]{64}$/);

      // Despite a moving head, finish the old range before scanning the new block.
      head++;
      clock = 0;
      const second = await runPass(p);
      expect(second.scanBudgetExceeded).toBe(true);
      expect(second.deposits).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
      expect(await store.getScanCursor('ethereum')).toBe(32);
      expect(await store.getScanProgress('ethereum'))
        .toMatchObject({ windowFrom: 32, windowTo: 32, nextBatch: 1 });
      clock = 0;
      await runPass(p);
      expect(await store.getScanCursor('ethereum')).toBe(33);
      expect(await store.getScanProgress('ethereum')).toBeUndefined();
      expect(await store.findOperationByKey(`ethereum:${depositTx.toLowerCase()}:0`))
        .toMatchObject({ account: 'w3', amountRaw: '1000000', status: 'completed' });
      expect((await store.getReserve('hkd'))?.reserveRaw).toBe(1_000_000n);
      expect((await store.getHolderBalance('hkd', 'w3'))?.availableRaw).toBe(1_000_000n);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the open window plan when the watch plan changes', async () => {
    // Pass 1 stops after asset A with a checkpoint for [A, B]. Removing A before
    // the restart must not turn B into batch zero and skip it: the open window
    // keeps its fixed plan, so batch 1 is still B.
    const store = new MemoryStore();
    const asset = (id: string, contract: string): AssetConfig => ({
      assetId: id, symbol: id.toUpperCase(), depositKind: 'evm', depositAddressMode: 'per-user',
      contract, externalDecimals: 6, l1Decimals: 6,
      maxSupplyRaw: 10n ** 18n, maxMintRaw: 10n ** 12n, enabled: true,
    });
    const assetA = asset('aaa', `0x${'aa'.repeat(20)}`);
    const assetB = asset('bbb', `0x${'bb'.repeat(20)}`);
    const addressA = `0x${'11'.repeat(20)}`;
    const addressB = `0x${'22'.repeat(20)}`;
    const exchange = `0x${'ee'.repeat(20)}`;
    const depositTx = `0x${'ef'.repeat(32)}`;
    const depositLog = {
      address: assetB.contract,
      topics: [TRANSFER_TOPIC, padAddress(exchange), padAddress(addressB)],
      data: `0x${1_000_000n.toString(16).padStart(64, '0')}`,
      blockNumber: '0x1f',
      transactionHash: depositTx,
      logIndex: '0x0',
    };

    let clock = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const chain = (assets: AssetConfig[]) => new EvmChainClient({
        rpcUrl: 'http://rpc.test',
        assets,
        addressBatch: 1,
        timeoutMs: 10_000,
        depositAddresses: async (entry) => [{
          address: entry.assetId === assetA.assetId ? addressA : addressB,
          account: entry.assetId === assetA.assetId ? 'holder-a' : 'holder-b',
        }],
        fetchImpl: (async (_url: string, init: { body?: string }) => {
          const body = JSON.parse(init.body ?? '{}') as {
            method: string;
            params: Array<{ topics?: unknown[] }>;
          };
          if (body.method === 'eth_getBlockByNumber') {
            return { ok: true, json: async () => ({ result: { number: '0x1f' } }) };
          }
          clock += 20;
          const topic = body.params[0]?.topics?.[2];
          const watched = Array.isArray(topic) ? topic : [topic];
          return {
            ok: true,
            json: async () => ({ result: watched.includes(padAddress(addressB)) ? [depositLog] : [] }),
          };
        }) as unknown as typeof fetch,
      });
      const p: Pipeline = {
        store,
        assets: [assetA, assetB],
        chain: chain([assetA, assetB]),
        fromBlock: 0,
        live: false,
        minter: {
          issue: async () => ({ txHash: '0xissue' }),
          pay: async () => ({ txHash: '0xmint' }),
        },
        treasury: { release: async () => ({ txHash: '0xrelease' }) },
        verifyDeposit: async () => true,
        mintingEnabled: true,
        releaseEnabled: false,
        staleClaimMs: 600_000,
        scanBudgetMs: 15,
        close: async () => {},
      };

      clock = 0;
      const first = await runPass(p);
      expect(first.scanBudgetExceeded).toBe(true);
      expect(await store.getScanCursor('ethereum')).toBeUndefined();
      expect(await store.getScanProgress('ethereum')).toMatchObject({
        windowFrom: 0, windowTo: 31, nextBatch: 1,
      });

      // A is removed: B becomes batch zero of a freshly built plan, but this
      // window keeps the plan it opened with.
      p.assets = [assetB];
      p.chain = chain([assetB]);
      clock = 0;
      const second = await runPass(p);
      expect(second.scanBudgetExceeded).toBeUndefined();
      expect(second.deposits).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
      expect(await store.getScanCursor('ethereum')).toBe(32);
      expect(await store.getScanProgress('ethereum')).toBeUndefined();
      expect(await store.findOperationByKey(`ethereum:${depositTx.toLowerCase()}:0`))
        .toMatchObject({ assetId: 'bbb', account: 'holder-b', status: 'completed' });

      // Exactly once: another pass has nothing new to scan or credit.
      clock = 0;
      await runPass(p);
      expect((await store.getHolderBalance('bbb', 'holder-b'))?.availableRaw).toBe(1_000_000n);
      expect((await store.getReserve('bbb'))?.supplyRaw).toBe(1_000_000n);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not restart an open window when a new address is allocated each pass', async () => {
    // Routine address allocation must not invalidate the fixed plan. The target
    // deposit is in address 03; addresses 04/05 are added between passes.
    const store = new MemoryStore();
    const contract = `0x${'cc'.repeat(20)}`;
    const exchange = `0x${'ee'.repeat(20)}`;
    const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
    const allocated = [
      { address: address(1), account: 'w1' },
      { address: address(2), account: 'w2' },
      { address: address(3), account: 'w3' },
    ];
    const depositTx = `0x${'ce'.repeat(32)}`;
    const asset: AssetConfig = {
      assetId: 'hkd', symbol: 'HKD', depositKind: 'evm', depositAddressMode: 'per-user',
      contract, externalDecimals: 6, l1Decimals: 6,
      maxSupplyRaw: 10n ** 18n, maxMintRaw: 10n ** 12n, enabled: true,
    };
    const depositLog = {
      address: contract,
      topics: [TRANSFER_TOPIC, padAddress(exchange), padAddress(allocated[2]!.address)],
      data: `0x${1_000_000n.toString(16).padStart(64, '0')}`,
      blockNumber: '0x1f',
      transactionHash: depositTx,
      logIndex: '0x0',
    };

    let clock = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const chain = new EvmChainClient({
        rpcUrl: 'http://rpc.test',
        assets: [asset],
        addressBatch: 1,
        timeoutMs: 10_000,
        depositAddresses: async () => allocated,
        fetchImpl: (async (_url: string, init: { body?: string }) => {
          const body = JSON.parse(init.body ?? '{}') as {
            method: string;
            params: Array<{ topics?: unknown[] }>;
          };
          if (body.method === 'eth_getBlockByNumber') {
            return { ok: true, json: async () => ({ result: { number: '0x1f' } }) };
          }
          clock += 10;
          const topic = body.params[0]?.topics?.[2];
          const watched = Array.isArray(topic) ? topic : [topic];
          return {
            ok: true,
            json: async () => ({
              result: watched.includes(padAddress(allocated[2]!.address)) ? [depositLog] : [],
            }),
          };
        }) as unknown as typeof fetch,
      });
      const p: Pipeline = {
        store,
        assets: [asset],
        chain,
        fromBlock: 0,
        live: false,
        minter: {
          issue: async () => ({ txHash: '0xissue' }),
          pay: async () => ({ txHash: '0xmint' }),
        },
        treasury: { release: async () => ({ txHash: '0xrelease' }) },
        verifyDeposit: async () => true,
        mintingEnabled: true,
        releaseEnabled: false,
        staleClaimMs: 600_000,
        scanBudgetMs: 15,
        close: async () => {},
      };

      clock = 0;
      const first = await runPass(p);
      expect(first.scanBudgetExceeded).toBe(true);
      expect(await store.getScanCursor('ethereum')).toBeUndefined();
      expect(await store.getScanProgress('ethereum')).toMatchObject({
        windowFrom: 0, windowTo: 31, nextBatch: 2,
      });
      expect(typeof (await store.getScanProgress('ethereum'))?.plan).toBe('string');

      // A new address arrives before every pass; the open plan must not shift.
      allocated.push({ address: address(4), account: 'w4' });
      clock = 0;
      const second = await runPass(p);
      expect(second.deposits).toEqual({ recorded: 1, skipped: 0, deferred: 0 });
      expect(await store.getScanCursor('ethereum')).toBe(32);
      expect(await store.getScanProgress('ethereum')).toBeUndefined();

      allocated.push({ address: address(5), account: 'w5' });
      clock = 0;
      await runPass(p);
      expect(await store.findOperationByKey(`ethereum:${depositTx.toLowerCase()}:0`))
        .toMatchObject({ account: 'w3', status: 'completed' });
      expect((await store.getHolderBalance('hkd', 'w3'))?.availableRaw).toBe(1_000_000n);
      expect((await store.getReserve('hkd'))?.reserveRaw).toBe(1_000_000n);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('stops a stalled finalized-head read at the scan budget and settles a recorded payout', async () => {
    const store = new MemoryStore();
    await store.putReserve({ assetId: 'hkd', reserveRaw: 1000n, supplyRaw: 0n, dustRaw: 0n });
    await store.saveOperation({
      id: 'op-paid', kind: 'deposit', assetId: 'hkd', account: 'w1',
      amountRaw: '1000', l1AmountRaw: '1000', status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xpaid', logIndex: 0 },
      payoutRef: '0xmint', attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    // An unpaid deposit depends on the same RPC for receipt verification; a
    // head timeout says nothing about it, so it must stay queued.
    await store.saveOperation({
      id: 'op-unpaid', kind: 'deposit', assetId: 'hkd', account: 'w2',
      amountRaw: '1000', l1AmountRaw: '1000', status: 'pending',
      ref: { chain: 'ethereum', txHash: '0xunpaid', logIndex: 0 },
      attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const deposits = vi.fn(async () => {
      throw new Error('must not scan after the head budget expired');
    });
    const verifyDeposit = vi.fn(async () => {
      throw new Error('receipt verification must not run during the head outage');
    });
    const chain: ChainClient = {
      finalizedBlock: async (_chain, deadline) => {
        const wait = deadline === undefined ? 0 : Math.min(200, Math.max(0, deadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, wait));
        // A stalled provider never answers within the budget.
        if (deadline !== undefined) throw new ScanBudgetExceededError();
        return 100;
      },
      deposits,
      redemptions: async () => [],
      depositWindow: 10,
    };

    const started = Date.now();
    const p: Pipeline = {
      ...pipelineFor(store, chain),
      scanBudgetMs: 30,
      verifyDeposit,
    };
    const summary = await runPass(p);
    expect(Date.now() - started).toBeLessThan(500);
    expect(summary.scanBudgetExceeded).toBe(true);
    // An orderly budget stop is not a scanner outage.
    expect(summary.scanError).toBeUndefined();
    expect(deposits).not.toHaveBeenCalled();
    expect(verifyDeposit).not.toHaveBeenCalled();
    expect((await store.getOperation('op-unpaid'))?.status).toBe('pending');
    expect(summary.executed?.completed).toBe(1);
    expect((await store.getOperation('op-paid'))?.status).toBe('completed');
    // A head timeout made no scan progress: unlike an ordinary budget yield it
    // must be visible to cron and the heartbeat.
    expect(summary.scanHeadTimeout).toBe(true);
    expect(passNeedsAttention(summary)).toBe(true);
    let health: LoopHealth = {
      ok: true, unresolvedSince: null, failed: 0, breaches: 0,
    };
    health = nextLoopHealth(health, summary, '2026-01-01T00:00:01.000Z');
    expect(health).toMatchObject({ ok: false, scanHeadTimeout: true });

    // Repeated head timeouts stay unhealthy even though settlement succeeded.
    const again = await runPass(p);
    expect(again.scanHeadTimeout).toBe(true);
    expect(verifyDeposit).not.toHaveBeenCalled();
    expect((await store.getOperation('op-unpaid'))?.status).toBe('pending');
    health = nextLoopHealth(health, again, '2026-01-01T00:00:02.000Z');
    expect(health.ok).toBe(false);
  });

  it('flags an unhealthy one-shot pass for cron', () => {
    const healthy: PassSummary = {
      deposits: null,
      redemptions: null,
      recovered: { released: 0, flagged: 0 },
      executed: { completed: 1, failed: 0, skipped: 0 },
      attestations: 0,
      breaches: 0,
      unresolvedFailures: 0,
    };
    expect(passNeedsAttention(healthy)).toBe(false);
    expect(passNeedsAttention({ ...healthy, scanError: 'rpc down' })).toBe(true);
    expect(passNeedsAttention({ ...healthy, scanHeadTimeout: true })).toBe(true);
    expect(passNeedsAttention({ ...healthy, breaches: 1 })).toBe(true);
    expect(passNeedsAttention({ ...healthy, unresolvedFailures: 2 })).toBe(true);
    expect(passNeedsAttention({ ...healthy, executed: { completed: 1, failed: 1, skipped: 0 } }))
      .toBe(true);
  });
});
