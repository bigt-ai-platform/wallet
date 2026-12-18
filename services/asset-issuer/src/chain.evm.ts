/**
 * EVM deposit source over plain JSON-RPC.
 *
 * Reads ERC-20 `Transfer` logs into the configured custody address and the
 * `finalized` block number. No SDK: two eth_* calls and a topic decode, so it
 * runs against any provider or our own node.
 *
 * Deliberately **not** implemented here:
 *
 * - **Native ETH deposits** — a JSON-RPC node cannot list an address's native
 *   transfers; that needs the address index the wallet already uses
 *   (`/ethindex`). Wire it as a second `DepositSource` when the issuer needs it.
 * - **L1 redemptions** — those live on `L1-order`, not EVM; `redemptions()`
 *   returns an empty list and the caller must supply the L1 source.
 * - **Account mapping** — the external sender/recipient is not an L1 address.
 *   `mapAccount` is the seam where the service resolves it; when it returns
 *   undefined the deposit is skipped rather than credited to a stranger.
 */

import { createHash } from 'node:crypto';
import { evmDepositSources, type AssetConfig } from './config.js';
import { isFinalized, isEvmTransactionHash, fromL1Amount, type ExternalPayoutStatus, type Operation } from './domain.js';
import {
  ScanBudgetExceededError,
  type ChainClient, type DepositObservation, type RedemptionObservation, type ScanWindowOptions,
} from './watcher.js';

/** keccak256("Transfer(address,address,uint256)") */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** The mint/burn sender in an ERC-20 `Transfer` log. */
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** One allocated per-user deposit address and the L1 account it credits. */
export interface DepositAddressEntry {
  address: string;
  account: string;
}

/** One `eth_getLogs` unit in the ordered watch plan. */
interface DepositBatchUnit {
  asset: AssetConfig;
  /** Pinned ERC-20 contract this unit scans (one per EVM deposit source). */
  contract?: string;
  byAddress: Map<string, string>;
  addresses: string[];
}

/** Serialized fixed plan for an open window (see `scan_progress.plan_json`). */
interface StoredDepositPlan {
  version: 1;
  units: Array<{
    assetId: string;
    contract: string | null;
    /** `[address, credited account]`; a shared custody address has no account. */
    entries: Array<[string, string | null]>;
  }>;
}

export interface EvmChainClientOptions {
  rpcUrl: string;
  /** Chain label recorded on operations, e.g. `ethereum`. */
  chain?: string;
  assets: AssetConfig[];
  /**
   * Per-request deadline, including reading the response body. A provider that
   * accepts the request and stalls must not hold the settlement pass open.
   */
  timeoutMs?: number;
  /**
   * Per-user addresses allocated for an asset. When omitted only
   * `asset.custodyAddress` (shared custody) is watched.
   */
  depositAddresses?: (asset: AssetConfig) => Promise<DepositAddressEntry[]>;
  /** Map an external address to the L1 account to credit (shared-address rail). */
  mapAccount?: (externalAddress: string, asset: AssetConfig) => string | undefined;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Inclusive block range per `eth_getLogs` call (providers cap this). */
  logChunk?: number;
  /** Addresses per `topics[2]` filter; providers cap the array size. */
  addressBatch?: number;
}

export class EvmChainClient implements ChainClient {
  private readonly rpcUrl: string;
  private readonly chain: string;
  private readonly assets: AssetConfig[];
  private readonly mapAccount: (external: string, asset: AssetConfig) => string | undefined;
  private readonly depositAddresses: (asset: AssetConfig) => Promise<DepositAddressEntry[]>;
  private readonly fetchImpl: typeof fetch;
  private readonly logChunk: number;
  private readonly addressBatch: number;
  private readonly timeoutMs: number;
  private rpcId = 0;

  constructor(options: EvmChainClientOptions) {
    this.rpcUrl = options.rpcUrl;
    this.chain = options.chain ?? 'ethereum';
    this.assets = options.assets;
    // Fail closed: without an explicit Ethereum -> L1 account map a transfer to
    // a shared address has no attributable owner, and the sender is usually an
    // exchange hot wallet. Crediting it would mint to an account that cannot be
    // paid on L1. Per-user addresses are the supported attribution key.
    this.mapAccount = options.mapAccount ?? (() => undefined);
    this.depositAddresses = options.depositAddresses ?? (async () => []);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logChunk = Math.max(1, options.logChunk ?? 2000);
    this.addressBatch = Math.max(1, options.addressBatch ?? 100);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 15_000);
  }

  /** Inclusive block range one `deposits(fromBlock)` call scans. */
  get depositWindow(): number {
    return this.logChunk;
  }

  async finalizedBlock(_chain: string, deadline?: number): Promise<number> {
    const block = await this.rpc<{ number: string } | null>(
      'eth_getBlockByNumber', ['finalized', false], deadline,
    );
    if (!block?.number) {
      // Never fall back to 'latest': minting on confirmations is the exact bug
      // the finality gate exists to prevent.
      throw new Error('RPC did not return a finalized block; refusing to treat latest as final');
    }
    return Number.parseInt(block.number, 16);
  }

  /** ERC-20 `totalSupply()` at the latest block, for bridge reconciliation. */
  async totalSupply(asset: AssetConfig): Promise<bigint> {
    if (!asset.contract) throw new Error(`asset ${asset.assetId} has no contract`);
    const result = await this.rpc<string>('eth_call', [
      { to: asset.contract, data: '0x18160ddd' },
      'latest',
    ]);
    return result && result !== '0x' ? BigInt(result) : 0n;
  }

  /**
   * Immutable ERC-20 `cap()` at the latest block. A bridge admission must use
   * `min(config.maxSupplyRaw, cap())`: a config cap above the deployed contract
   * cap admits a wrap whose mint reverts after the user's L1 BIG is in custody.
   */
  async cap(asset: AssetConfig): Promise<bigint> {
    if (!asset.contract) throw new Error(`asset ${asset.assetId} has no contract`);
    const result = await this.rpc<string>('eth_call', [
      { to: asset.contract, data: '0x355274ea' },
      'latest',
    ]);
    return result && result !== '0x' ? BigInt(result) : 0n;
  }

  /**
   * ERC-20 `balanceOf(address)` at the latest block. Not used by the bridge
   * probe: ERC-20 custody is the ledger's recorded unwrap total.
   */
  async balanceOf(asset: AssetConfig, address: string): Promise<bigint> {
    if (!asset.contract) throw new Error(`asset ${asset.assetId} has no contract`);
    const data = `0x70a08231${padAddress(address).slice(2)}`;
    const result = await this.rpc<string>('eth_call', [
      { to: asset.contract, data },
      'latest',
    ]);
    return result && result !== '0x' ? BigInt(result) : 0n;
  }

  async deposits(
    fromBlock: number,
    toBlock?: number,
    options: ScanWindowOptions = {},
  ): Promise<DepositObservation[]> {
    const out: DepositObservation[] = [];
    const end = toBlock ?? fromBlock + this.logChunk - 1;
    const deadline = options.deadline;

    // The window is scanned as many sequential `eth_getLogs` calls (per asset and
    // per address batch). Check the pass deadline before each one and bound the
    // request itself by the remaining time, so 100 slow batches cannot overrun a
    // 60 s budget simply because no single request timed out.
    const checkBudget = (): void => {
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new ScanBudgetExceededError();
      }
    };

    // A resumed window keeps the plan persisted when it opened: allocating a new
    // deposit address mid-window must not shift indexes or reset progress. New
    // addresses are appended after the existing units, so they are still scanned
    // in this window without invalidating completed batches.
    let units: DepositBatchUnit[] | undefined;
    let restored = false;
    if (options.plan) {
      units = this.parsePlan(options.plan);
      restored = units !== undefined;
    }
    const current = await this.buildUnits(checkBudget);
    let planChanged = units === undefined;
    if (units) {
      const merged = this.mergeNewUnits(units, current);
      planChanged = merged.length !== units.length;
      units = merged;
    } else {
      units = current;
    }
    const planFingerprint = this.fingerprint(units);
    // `onPlan` must persist the index the scan will actually resume from, not
    // the caller's old one. When a previous-version checkpoint carried no plan
    // (or its fingerprint no longer matches), the scan restarts at batch zero;
    // writing the stale index beside the replacement plan would let a crash
    // right after this write skip every batch before it on the next pass.
    const startBatch = (restored || options.planFingerprint === planFingerprint)
      ? Math.max(0, Math.trunc(options.startBatch ?? 0))
      : 0;
    if (planChanged) {
      await options.onPlan?.(this.serializePlan(units), planFingerprint, startBatch);
    }

    for (let index = 0; index < units.length; index += 1) {
      if (index < startBatch) {
        // This batch was committed and checkpointed by an earlier pass.
        continue;
      }
      checkBudget();
      const { asset, contract, byAddress, addresses: batch } = units[index]!;
      if (!contract) continue;
      const topic = batch.length === 1 ? padAddress(batch[0]!) : batch.map((address) => padAddress(address));
      const logs = await this.rpc<RawLog[] | null>('eth_getLogs', [{
        address: contract,
        fromBlock: toHex(fromBlock),
        toBlock: toHex(end),
        topics: [TRANSFER_TOPIC, null, topic],
      }], deadline);
      // `eth_getLogs` must return an array. Some providers answer
      // `{result: null}` for a malformed/overloaded request; treating that as an
      // empty batch would checkpoint the batch and advance the window past real
      // deposits. Fail the scan so the window is replayed instead.
      if (!Array.isArray(logs)) {
        throw new Error('RPC eth_getLogs returned a non-array result');
      }
      const batchObservations: DepositObservation[] = [];
      for (const log of logs) {
        const observation = this.toObservation(asset, log, byAddress, contract);
        if (observation) batchObservations.push(observation);
      }
      if (options.onObservations) await options.onObservations(batchObservations);
      else out.push(...batchObservations);
      // Checkpoint only after the observations are accepted, so a crash cannot
      // advance past a batch whose deposits were never recorded.
      await options.onBatch?.(index + 1, planFingerprint);
    }
    // One range per call: the caller advances its own cursor using the
    // finalized head, so a long backfill is a caller loop.
    return out;
  }

  /** Build the ordered plan from the current assets/addresses. */
  private async buildUnits(checkBudget: () => void): Promise<DepositBatchUnit[]> {
    const units: DepositBatchUnit[] = [];
    for (const asset of this.assets) {
      if (!asset.enabled) continue;
      for (const source of evmDepositSources(asset)) {
        checkBudget();
        // Attribution: a per-user address maps to its L1 account; the shared
        // custody address (if configured) falls back to `mapAccount(from)`.
        const allocated = await this.depositAddresses(asset);
        checkBudget();
        const byAddress = new Map<string, string>();
        for (const entry of allocated) byAddress.set(entry.address.toLowerCase(), entry.account);

        const watch = new Set<string>(byAddress.keys());
        if (source.custodyAddress) watch.add(source.custodyAddress.toLowerCase());
        if (source.depositAddress) watch.add(source.depositAddress.toLowerCase());
        if (watch.size === 0) continue;

        // Stable order keeps the plan deterministic within a window.
        const addresses = [...watch].sort();
        for (let offset = 0; offset < addresses.length; offset += this.addressBatch) {
          units.push({
            asset,
            contract: source.contract,
            byAddress,
            addresses: addresses.slice(offset, offset + this.addressBatch),
          });
        }
      }
    }
    return units;
  }

  /**
   * Append units for addresses that are not in the open window's plan yet.
   * Existing unit indexes stay unchanged; new work is added at the end.
   */
  private mergeNewUnits(base: DepositBatchUnit[], current: DepositBatchUnit[]): DepositBatchUnit[] {
    const known = new Set<string>();
    const key = (unit: DepositBatchUnit, address: string) =>
      `${unit.asset.assetId}:${(unit.contract ?? '').toLowerCase()}:${address}`;
    for (const unit of base) {
      for (const address of unit.addresses) known.add(key(unit, address));
    }
    const appended: DepositBatchUnit[] = [];
    for (const unit of current) {
      const fresh = unit.addresses.filter((address) => !known.has(key(unit, address)));
      if (fresh.length === 0) continue;
      for (const address of fresh) known.add(key(unit, address));
      appended.push({ asset: unit.asset, contract: unit.contract, byAddress: unit.byAddress, addresses: fresh });
    }
    return appended.length > 0 ? [...base, ...appended] : base;
  }

  /** Serialize the exact units so a resumed pass does not rebuild them. */
  private serializePlan(units: DepositBatchUnit[]): string {
    const plan: StoredDepositPlan = {
      version: 1,
      units: units.map((unit) => ({
        assetId: unit.asset.assetId,
        contract: unit.contract ?? null,
        entries: unit.addresses.map((address) => [address, unit.byAddress.get(address) ?? null]),
      })),
    };
    return JSON.stringify(plan);
  }

  /** Restore a persisted plan; an invalid/old row falls back to a fresh build. */
  private parsePlan(json: string): DepositBatchUnit[] | undefined {
    try {
      const parsed = JSON.parse(json) as Partial<StoredDepositPlan>;
      if (parsed.version !== 1 || !Array.isArray(parsed.units)) return undefined;
      const units: DepositBatchUnit[] = [];
      for (const stored of parsed.units) {
        if (!stored || typeof stored.assetId !== 'string' || !Array.isArray(stored.entries)) {
          return undefined;
        }
        const contract = typeof stored.contract === 'string' ? stored.contract : undefined;
        const asset = this.assets.find((candidate) => candidate.assetId === stored.assetId
          && evmDepositSources(candidate).some((source) => (
            source.contract.toLowerCase() === (contract ?? '').toLowerCase()
          )))
          ?? {
            assetId: stored.assetId,
            symbol: stored.assetId.toUpperCase(),
            depositKind: 'evm' as const,
            contract,
            externalDecimals: 0,
            l1Decimals: 0,
            maxSupplyRaw: 0n,
            maxMintRaw: 0n,
            enabled: true,
          };
        const addresses: string[] = [];
        const byAddress = new Map<string, string>();
        for (const entry of stored.entries) {
          if (!Array.isArray(entry) || typeof entry[0] !== 'string') return undefined;
          const address = entry[0].toLowerCase();
          addresses.push(address);
          if (typeof entry[1] === 'string') byAddress.set(address, entry[1]);
        }
        if (addresses.length > 0) units.push({ asset, contract, byAddress, addresses });
      }
      return units;
    } catch {
      return undefined;
    }
  }

  /** Stable identity of the ordered watch plan used by the checkpoint. */
  private fingerprint(units: DepositBatchUnit[]): string {
    return createHash('sha256').update(JSON.stringify({
      chain: this.chain,
      addressBatch: this.addressBatch,
      units: units.map((unit) => ({
        assetId: unit.asset.assetId,
        contract: unit.contract ?? null,
        addresses: unit.addresses,
      })),
    })).digest('hex');
  }

  /** The L1 redemption source is separate; this client never returns any. */
  async redemptions(_fromBlock: number): Promise<RedemptionObservation[]> {
    return [];
  }

  /**
   * Re-verify an observed deposit at execution time. The DB row is not proof:
   * the receipt must still be successful, the matching log must still be at
   * the recorded index, the recipient must map to the same account, and the
   * block must be finalized.
   */
  async verifyDeposit(operation: Operation, asset: AssetConfig): Promise<boolean> {
    if (!operation.ref || operation.ref.chain !== this.chain) return false;
    const sources = evmDepositSources(asset);
    if (sources.length === 0) return false;

    const receipt = await this.rpc<RawReceipt | null>('eth_getTransactionReceipt', [operation.ref.txHash]);
    if (!receipt || receipt.status !== '0x1' || !receipt.blockNumber) return false;

    const blockNumber = Number.parseInt(receipt.blockNumber, 16);
    if (!isFinalized(await this.finalizedBlock(this.chain), blockNumber)) return false;

    const byAddress = new Map<string, string>();
    for (const entry of await this.depositAddresses(asset)) {
      byAddress.set(entry.address.toLowerCase(), entry.account);
    }

    for (const source of sources) {
      const log = (receipt.logs ?? []).find((candidate) => (
        candidate.address?.toLowerCase() === source.contract.toLowerCase()
        && candidate.topics?.[0]?.toLowerCase() === TRANSFER_TOPIC
        && Number.parseInt(candidate.logIndex, 16) === operation.ref!.logIndex
      ));
      if (!log || !log.topics || log.topics.length < 3) continue;

      const from = unpadAddress(log.topics[1]!);
      const to = unpadAddress(log.topics[2]!);
      if (!from || !to) return false;
      // A bridge wrap mints the ERC-20 to an address that may itself be a
      // per-user deposit address. A mint is not an unwrap deposit: counting it
      // would pay the same value out on L1 a second time.
      if (asset.bridge && from === ZERO_ADDRESS) return false;
      if (BigInt(log.data).toString() !== operation.amountRaw) return false;

      const account = byAddress.get(to.toLowerCase()) ?? this.mapAccount(from, asset);
      return account === operation.account;
    }
    return false;
  }

  /**
   * Verify a recorded external payout before the ledger is settled. The hash is
   * a durable do-not-resend marker, but it is not proof of payment: a
   * transaction can be pending, revert, or transfer a different token/amount to
   * a different address. Only a finalized receipt with the expected ERC-20
   * `Transfer` log may retire supply and reserve.
   */
  async verifyPayout(operation: Operation, asset: AssetConfig): Promise<ExternalPayoutStatus> {
    if (!operation.payoutRef || !isEvmTransactionHash(operation.payoutRef)) return 'mismatch';
    if (!asset.contract) return 'mismatch';

    const receipt = await this.rpc<RawReceipt | null>(
      'eth_getTransactionReceipt', [operation.payoutRef],
    );
    // A node that has not indexed the transaction yet may return null. That is
    // "pending", not "paid" and not "failed".
    if (!receipt || !receipt.blockNumber) return 'pending';
    const blockNumber = Number.parseInt(receipt.blockNumber, 16);
    if (!isFinalized(await this.finalizedBlock(this.chain), blockNumber)) return 'pending';
    if (receipt.status !== '0x1') return 'reverted';

    const destination = (operation.destination ?? operation.externalRef ?? '').trim().toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(destination)) return 'mismatch';
    let expected: bigint;
    try {
      expected = operation.kind === 'transfer'
        ? BigInt(operation.amountRaw)
        : fromL1Amount(operation.l1AmountRaw, asset.l1Decimals, asset.externalDecimals);
    } catch {
      return 'mismatch';
    }

    const log = (receipt.logs ?? []).find((candidate) => {
      if (candidate.address?.toLowerCase() !== asset.contract!.toLowerCase()) return false;
      if (candidate.topics?.[0]?.toLowerCase() !== TRANSFER_TOPIC) return false;
      if (!candidate.topics || candidate.topics.length < 3) return false;
      const from = unpadAddress(candidate.topics[1]!);
      const to = unpadAddress(candidate.topics[2]!);
      if (!to || to.toLowerCase() !== destination) return false;
      // A wrap is a mint: a transfer from another holder to the same address
      // must not satisfy it.
      if (operation.kind === 'wrap' && from !== ZERO_ADDRESS) return false;
      try {
        return BigInt(candidate.data) === expected;
      } catch {
        return false;
      }
    });
    return log ? 'confirmed' : 'mismatch';
  }

  private toObservation(
    asset: AssetConfig,
    log: RawLog,
    byAddress: Map<string, string>,
    contract?: string,
  ): DepositObservation | undefined {
    if (!log.topics || log.topics.length < 3) return undefined;
    if (log.topics[0]!.toLowerCase() !== TRANSFER_TOPIC) return undefined;
    if (contract && log.address?.toLowerCase() !== contract.toLowerCase()) return undefined;
    const from = unpadAddress(log.topics[1]!);
    const to = unpadAddress(log.topics[2]!);
    if (!from || !to) return undefined;
    // A bridge wrap mints the ERC-20 to an address that may itself be a
    // per-user deposit address. A mint is not an unwrap deposit: counting it
    // would pay the same value out on L1 a second time.
    if (asset.bridge && from === ZERO_ADDRESS) return undefined;
    const value = BigInt(log.data);
    if (value <= 0n) return undefined;
    // The destination address is the attribution key when it was allocated to
    // a user; only the shared custody address falls back to the sender.
    const account = byAddress.get(to.toLowerCase()) ?? this.mapAccount(from, asset);
    if (!account) return undefined;
    return {
      assetId: asset.assetId,
      account,
      externalRaw: value.toString(),
      chain: this.chain,
      txHash: log.transactionHash,
      logIndex: Number.parseInt(log.logIndex, 16),
      blockNumber: Number.parseInt(log.blockNumber, 16),
    };
  }

  private async rpc<T>(method: string, params: unknown[], deadline?: number): Promise<T> {
    let timeoutMs = this.timeoutMs;
    let budgetBound = false;
    if (deadline !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ScanBudgetExceededError();
      // Never let a single request run past the pass budget: use the smaller of
      // the per-request timeout and the time left in the scan.
      if (remaining < timeoutMs) {
        timeoutMs = Math.max(1, Math.floor(remaining));
        budgetBound = true;
      }
    }
    try {
      const response = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.rpcId, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`RPC ${method} HTTP ${response.status}`);
      const body = (await response.json()) as { result?: T; error?: { message?: string } };
      if (body.error) throw new Error(`RPC ${method}: ${body.error.message ?? 'error'}`);
      if (body.result === undefined) throw new Error(`RPC ${method}: empty result`);
      return body.result;
    } catch (error) {
      // A timeout caused by the shortened budget is an orderly stop, not an
      // outage: settlement must still run and the window is rescanned next pass.
      if (budgetBound && isAbortError(error)) throw new ScanBudgetExceededError();
      throw error;
    }
  }
}

function isAbortError(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
}

interface RawReceipt {
  status?: string;
  blockNumber?: string;
  logs?: RawLog[];
}

/** 20-byte address → 32-byte topic word. */
export function padAddress(address: string): string {
  const clean = address.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`not an address: ${address}`);
  return `0x${'0'.repeat(24)}${clean}`;
}

/** 32-byte topic word → 20-byte address, or undefined when malformed. */
export function unpadAddress(topic: string): string | undefined {
  const clean = topic.toLowerCase().replace(/^0x/, '');
  if (clean.length !== 64) return undefined;
  return `0x${clean.slice(24)}`;
}

function toHex(value: number): string {
  return `0x${value.toString(16)}`;
}
