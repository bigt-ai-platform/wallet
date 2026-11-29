/**
 * L1 (bigt-ai) adapters for the issuer.
 *
 * Two seams:
 *
 * - `WalletLike` — the narrow slice of `bigt-ai-ts` this service uses. Tests
 *   inject a fake; production gets the real wallet from `createBigtAiWallet`.
 * - `BigtAiL1Minter` — reissues an asset's token and pays it to the holder.
 *
 * **Reissuance mints to the issuer wallet, then pays the holder.** The chain's
 * token-creation output is addressed by public key, and the issuer only knows
 * the holder's base58 address, so a two-step mint is the only correct path. The
 * intermediate balance is the issuer's own float, never credited to anyone.
 *
 * This binding has **not** run against a live chain in this repository: the
 * first execution must be on Test with `ALLOW_LIVE_L1=1`, one asset, one unit.
 * The wrapper logic (ordering, guards, mapping) is covered by unit tests.
 */

import type { AssetConfig } from './config.js';
import type { Operation } from './domain.js';
import type { SignerContext, L1Minter, Treasury } from './executor.js';
import type { OutputsSource } from './l1.read.js';
import { withSignerDeadline, l1Signal } from './l1Transport.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChainClient, DepositObservation, RedemptionObservation, ScanWindowOptions } from './watcher.js';

export interface L1TokenOutput {
  blockHash: string;
  txHash: string;
  index: number;
  valueRaw: bigint;
  tokenId: string;
  address: string;
  /** Memo carried by the payment output (the redemption binding). */
  memo: string;
  confirmed: boolean;
  /**
   * The output has been consumed by a later transaction. Proofs must accept a
   * spent output (the custody key pays unwrap payouts from the same account
   * that receives wrap funding), while the liquid-custody probe must exclude
   * it. Read from the node's address-indexed history, never from
   * `getOutputs` (which only lists current, spendable outputs).
   */
  spent: boolean;
  /** A spend is broadcast but not yet confirmed: not liquid, still a valid proof. */
  spendPending: boolean;
}

/**
 * Liquid custody: only outputs that are confirmed, not spent and not
 * spend-pending at `address`. A spent output still proves a past payment (see
 * the verifiers) but cannot back another unwrap payout.
 */
export function liquidCustodyRaw(outputs: L1TokenOutput[], address: string): bigint {
  let total = 0n;
  for (const output of outputs) {
    if (output.address !== address) continue;
    if (!output.confirmed || output.spent || output.spendPending) continue;
    total += output.valueRaw;
  }
  return total;
}

/** The only `bigt-ai-ts` surface this service depends on. */
export interface WalletLike {
  /** Reissue `amountRaw` of `tokenId` to a fresh wallet-internal output. */
  reissue(asset: AssetConfig, amountRaw: string): Promise<{ blockHash: string }>;
  /** Submit one multi-signature round for the token (no-op under threshold 1). */
  multiSign(tokenId: string): Promise<void>;
  /** Signatures the node still wants before the token block is solid. */
  pendingSigns(tokenId: string): Promise<number>;
  /** Pay `amountRaw` of `tokenId` to a base58 address. */
  pay(tokenId: string, toAddress: string, amountRaw: string): Promise<{ txHash: string }>;
  /** Currently spendable outputs of `tokenId` held by this wallet. */
  tokenOutputs(tokenId: string): Promise<L1TokenOutput[]>;
}

export interface L1MinterOptions {
  wallet: WalletLike;
  assets: AssetConfig[];
  /** When false, `mint` throws instead of signing (dry-run / staging). */
  live: boolean;
  /** Delay between multi-sign attempts while a token block is not solid yet. */
  signaturePollMs?: number;
  signerTimeoutMs?: number;
}

export class BigtAiL1Minter implements L1Minter {
  constructor(private readonly options: L1MinterOptions) {}

  async issue(
    assetId: string,
    l1Raw: string,
    _context?: SignerContext,
  ): Promise<{ txHash: string }> {
    const asset = this.options.assets.find((a) => a.assetId === assetId);
    if (!asset) throw new Error(`unknown asset: ${assetId}`);
    if (!asset.l1TokenId) {
      throw new Error(`asset ${assetId} has no l1TokenId configured; run the issuance ceremony first`);
    }
    if (BigInt(l1Raw) <= BigInt(0)) throw new Error('mint amount must be > 0');
    if (!this.options.live) throw new Error('L1 minting is disabled (set ALLOW_LIVE_L1=1 on Test)');
    const { blockHash } = await withSignerDeadline(() => this.options.wallet.reissue(asset, l1Raw), this.options.signerTimeoutMs);
    if (!blockHash) throw new Error('issuance returned no block hash');
    return { txHash: blockHash };
  }

  async pay(
    assetId: string,
    account: string,
    l1Raw: string,
    _context?: SignerContext,
  ): Promise<{ txHash: string }> {
    const asset = this.options.assets.find((a) => a.assetId === assetId);
    if (!asset) throw new Error(`unknown asset: ${assetId}`);
    if (!asset.l1TokenId) {
      throw new Error(`asset ${assetId} has no l1TokenId configured; run the issuance ceremony first`);
    }
    if (!account) throw new Error('mint requires a destination account');
    if (BigInt(l1Raw) <= BigInt(0)) throw new Error('mint amount must be > 0');
    if (!this.options.live) throw new Error('L1 minting is disabled (set ALLOW_LIVE_L1=1 on Test)');
    // A token block is only solid once the node has every signature it asks for
    // (the issuer signs at creation; the chain's domain key is the second one).
    // Paying before that leaves the mint stuck, so drain first — proven on the
    // Java test infra: without this the token index never moved.
    const tokenId = asset.l1TokenId;
    return withSignerDeadline(async () => {
      // Native BIG (`bc`) has no minted token block to multi-sign. Asking the
      // node for signatures on it either errors or no-ops forever; the token is
      // genesis-issued on the order chain.
      if (tokenId !== 'bc') await this.drainSignatures(tokenId);
      const paid = await this.options.wallet.pay(tokenId, account, l1Raw);
      if (!paid.txHash) throw new Error('payment returned no transaction hash');
      return paid;
    }, this.options.signerTimeoutMs);
  }

  private async drainSignatures(tokenId: string): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if ((await this.options.wallet.pendingSigns(tokenId)) === 0) return;
      await this.options.wallet.multiSign(tokenId);
      await sleep(this.options.signaturePollMs ?? 1000, undefined, { signal: l1Signal() });
    }
    const pending = await this.options.wallet.pendingSigns(tokenId);
    if (pending !== 0) {
      throw new Error(`token ${tokenId.slice(0, 12)} still needs ${pending} signature(s)`);
    }
  }
}

/**
 * Redemptions arrive as ordinary L1 transfers to the issuer's redemption
 * address. We deliberately do **not** derive them from the issuer's own token
 * balance: that balance also holds freshly minted float, and using it as a
 * redemption signal would release external value for our own stock.
 *
 * **Diagnostics only.** The live pipeline no longer wires this source: a bare
 * L1 transfer has no destination and cannot authorize a release, and recording
 * it would consume the `(chain, txHash, logIndex)` a signed intent needs.
 * Redemptions are verified by `BigtAiRedemptionVerifier` instead.
 */
export class BigtAiRedemptionSource {
  constructor(
    private readonly wallet: WalletLike,
    private readonly assets: AssetConfig[],
    private readonly chain = 'l1-order',
  ) {}

  async redemptions(_fromBlock: number): Promise<RedemptionObservation[]> {
    const out: RedemptionObservation[] = [];
    for (const asset of this.assets) {
      if (!asset.enabled || !asset.l1TokenId || !asset.redemptionAddress) continue;
      for (const output of await this.wallet.tokenOutputs(asset.l1TokenId)) {
        // Defensive: a wallet that returns mixed outputs must not turn another
        // token's balance into a redemption.
        if (output.tokenId !== asset.l1TokenId) continue;
        if (!output.confirmed) continue;
        if (output.address !== asset.redemptionAddress) continue;
        if (output.valueRaw <= BigInt(0)) continue;
        out.push({
          assetId: asset.assetId,
          account: output.address,
          l1Raw: output.valueRaw.toString(),
          chain: this.chain,
          txHash: output.txHash,
          logIndex: output.index,
          blockNumber: 0,
        });
      }
    }
    return out;
  }
}

/**
 * Custody release is intentionally not implemented here: it needs the
 * HSM/MPC-backed treasury key and an approval flow, neither of which belongs in
 * this process. Failing loudly beats a half-signed release.
 */
export class RefusingTreasury implements Treasury {
  async release(
    assetId: string,
    _account: string,
    _destination: string,
    _externalRaw: string,
    _context?: SignerContext,
  ): Promise<{ txHash: string }> {
    throw new Error(
      `treasury release for ${assetId} is not configured: wire the HSM/MPC custody adapter before enabling redeem`,
    );
  }

  async mintWrapped(
    assetId: string,
    _destination: string,
    _externalRaw: string,
    _context?: SignerContext,
  ): Promise<{ txHash: string }> {
    throw new Error(
      `bridge mint for ${assetId} is not configured: wire the HSM/MPC minter before enabling wrap`,
    );
  }
}

export type RedemptionCheck = 'ok' | 'pending' | 'invalid';

/**
 * The redemption funding memo. The wallet puts it on the L1 payment so a
 * confirmed output can only authorize a release for the account that signed the
 * intent: the issuer recomputes this exact string from the operation. Keep the
 * client (`expo-app/sources/services/redeemIntent.ts`) byte-for-byte in sync.
 */
export function redemptionMemo(assetId: string, amountRaw: string, account: string): string {
  return `wallet-redeem:v1:${assetId.trim().toLowerCase()}:${amountRaw}:${account.trim()}`;
}

export interface RedemptionMatch {
  status: RedemptionCheck;
  /** Canonical hash (lower-case, no `0x`) of the matched funding output. */
  txHash?: string;
  /** Output index of the matched funding output. */
  logIndex?: number;
}

/**
 * Verifies that a redemption is backed by a real, finalized L1 return for the
 * **same account** that signed the intent.
 *
 * The issuer cannot pay out on its own holder-balance record alone: after a
 * spot trade the seller keeps that credit while the buyer holds the tokens, so
 * releasing on the credit would drain the reserve without retiring any supply.
 * A release therefore needs an L1 output paid to `redemptionAddress` for the
 * exact token and amount, carrying the `redemptionMemo` for this account, and
 * the operation's `(chain, txHash, logIndex)` is unique, so one return
 * authorizes one release. The matched outpoint is returned in canonical form so
 * the caller stores exactly what was verified (not a client-supplied spelling).
 */
export class BigtAiRedemptionVerifier {
  constructor(
    private readonly wallet: OutputsSource,
    private readonly assets: AssetConfig[],
  ) {}

  async check(operation: Operation, asset: AssetConfig): Promise<RedemptionMatch> {
    if (!operation.ref || operation.ref.chain !== 'l1-order') return { status: 'invalid' };
    if (!asset.l1TokenId || !asset.redemptionAddress) return { status: 'invalid' };
    const want = BigInt(operation.l1AmountRaw);
    if (want <= 0n) return { status: 'invalid' };
    const memo = redemptionMemo(asset.assetId, operation.l1AmountRaw, operation.account);

    const txHash = normalizeHash(operation.ref.txHash);
    // Address-indexed **history**, not the node's spendable-output list: the
    // custody account also pays unwrap payouts, so it can consume this funding
    // output before the worker re-verifies it. A spent output still proves the
    // user paid the exact amount/memo to custody.
    const outputs = await this.wallet.tokenOutputs(asset.l1TokenId);
    const inTx = outputs.filter((output) => normalizeHash(output.txHash) === txHash);
    if (inTx.length === 0) {
      // The transaction may not be indexed by this node yet; the caller retries.
      return { status: 'pending' };
    }
    for (const output of inTx) {
      if (output.tokenId !== asset.l1TokenId) continue;
      if (output.address !== asset.redemptionAddress) continue;
      if (output.valueRaw !== want) continue;
      // Binding: only the account that signed the intent can claim this return.
      if (output.memo !== memo) continue;
      return output.confirmed
        ? { status: 'ok', txHash: normalizeHash(output.txHash), logIndex: output.index }
        : { status: 'pending' };
    }
    return { status: 'invalid' };
  }

  async verify(operation: Operation, asset: AssetConfig): Promise<boolean> {
    const match = await this.check(operation, asset);
    if (match.status !== 'ok' || match.txHash === undefined || match.logIndex === undefined) {
      return false;
    }
    // Re-check the stored outpoint, not just "some output in this tx matched":
    // a tampered `logIndex` must fail closed.
    if (!operation.ref) return false;
    return normalizeHash(operation.ref.txHash) === match.txHash
      && operation.ref.logIndex === match.logIndex;
  }
}

function normalizeHash(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}

/**
 * Confirms an `unwrap` L1 payout.
 *
 * The payout transaction hash was reported by the signer, so it is only a
 * claim. The ledger may retire reserve/supply only once a **confirmed** output
 * of the asset's exact native token and amount sits at the operation's L1
 * account. A different account or amount means the signer response does not
 * match the requested transfer and must not settle.
 *
 * This reads the address's output **history**, so a payout the user has already
 * spent still settles the unwrap. `getOutputs` (current spendable outputs) was
 * the wrong view: the user can move the BIG before the worker's next pass,
 * leaving the row permanently pending with the ledger supply/reserve unretired.
 */
export class BigtAiL1PayoutVerifier {
  constructor(
    private readonly wallet: OutputsSource,
    private readonly assets: AssetConfig[],
  ) {}

  async verify(operation: Operation, asset: AssetConfig): Promise<boolean> {
    if (!operation.payoutRef) return false;
    if (!asset.l1TokenId) return false;
    if (!this.wallet.outputsFor) throw new Error('L1 payout verification requires an address-indexed outputs source');
    const want = BigInt(operation.l1AmountRaw);
    if (want <= 0n) return false;
    const txHash = normalizeHash(operation.payoutRef);
    const outputs = await this.wallet.outputsFor(operation.account, asset.l1TokenId);
    return outputs.some((output) => (
      normalizeHash(output.txHash) === txHash
      && output.tokenId === asset.l1TokenId
      && output.address === operation.account
      && output.valueRaw === want
      && output.confirmed
    ));
  }
}

/** Compose a `ChainClient` from the EVM deposit source plus L1 redemptions. */
export function composeChainClient(
  deposits: Pick<ChainClient, 'finalizedBlock' | 'deposits' | 'depositWindow'>,
  redemptions: Pick<ChainClient, 'redemptions'>,
): ChainClient {
  return {
    finalizedBlock: (chain: string, deadline?: number) => deposits.finalizedBlock(chain, deadline),
    deposits: (fromBlock: number, toBlock?: number, options?: ScanWindowOptions): Promise<DepositObservation[]> =>
      deposits.deposits(fromBlock, toBlock, options),
    redemptions: (fromBlock: number) => redemptions.redemptions(fromBlock),
    ...(deposits.depositWindow ? { depositWindow: deposits.depositWindow } : {}),
  };
}
