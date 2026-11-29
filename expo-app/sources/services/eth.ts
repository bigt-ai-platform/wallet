/**
 * Ethereum account / balances / transfers.
 *
 * The account is derived from the wallet's legacy EC key (`keyType === 'EC'`);
 * signing happens on device and only the signed raw transaction is broadcast.
 * Nothing here sends the private key over the network.
 */

import { ethIndexUrl, ethRpc, getEthChain, getEthTokens, assertEthChain } from './ethRpc';
import {
  addressFromPrivateKey,
  requireAddress,
  sameAddress,
  isAddress,
  hexToBytes,
  stripHexPrefix,
} from '@/lib/eth/address';
import { decodeString, decodeUint, encodeBalanceOf, encodeTransfer, ERC20_SELECTORS } from '@/lib/eth/abi';
import { signEip1559, type Eip1559TxParams } from '@/lib/eth/tx';
import { isRevertError, revertReason } from '@/lib/eth/errors';
import { knownTokenFor } from '@/lib/eth/deposits';
import { fetchWithTimeout } from '@/lib/eth/http';
import type { EthChain, EthToken } from '@/lib/eth/chains';

/** Native coin as a token-like asset (18 decimals). */
export const ETH_DECIMALS = 18;

export interface EthAsset {
  /** 'native' for the chain coin, otherwise the ERC-20 contract. */
  key: string;
  symbol: string;
  decimals: number;
  token?: EthToken;
}

export interface EthAssetBalance {
  asset: EthAsset;
  /** null when the balance could not be read (unknown, not zero). */
  raw: bigint | null;
}

export interface EthReceipt {
  status: 'success' | 'failed' | 'pending';
  blockNumber?: number;
  transactionHash: string;
}

/** Full fee/transaction data of a broadcast transaction. */
export interface EthFeeData {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** What a send actually signed (stored for Speed up / Cancel). */
export interface TransferResult {
  hash: string;
  from: string;
  nonce: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Fee presets, Binance-style: the priority fee is scaled around the network
 * median while maxFee keeps the 2x base-fee headroom.
 */
export type GasPreset = 'slow' | 'standard' | 'fast';

const PRESET_PRIORITY: Record<GasPreset, { num: bigint; den: bigint }> = {
  slow: { num: 8n, den: 10n },
  standard: { num: 1n, den: 1n },
  fast: { num: 15n, den: 10n },
};

function toQuantity(value: bigint | number): string {
  const big = typeof value === 'number' ? BigInt(value) : value;
  return `0x${big.toString(16)}`;
}

function fromQuantity(value: string | null | undefined): bigint {
  if (!value || value === '0x') return 0n;
  return BigInt(value);
}

function chainOr(chain?: EthChain): EthChain {
  return chain ?? getEthChain();
}

/** Checksummed Ethereum account for the wallet's EC private key. */
export function accountFromPrivateKey(privateKeyHex: string): string {
  return addressFromPrivateKey(privateKeyHex);
}

export function nativeAsset(chain: EthChain): EthAsset {
  return { key: 'native', symbol: chain.nativeSymbol, decimals: ETH_DECIMALS };
}

export function tokenAsset(token: EthToken): EthAsset {
  return { key: token.address.toLowerCase(), symbol: token.symbol, decimals: token.decimals, token };
}

export function assetsOf(chain: EthChain): EthAsset[] {
  return [nativeAsset(chain), ...getEthTokens(chain).map(tokenAsset)];
}

export async function getNativeBalance(address: string, chain?: EthChain): Promise<bigint> {
  const c = chainOr(chain);
  return fromQuantity(await ethRpc<string>('eth_getBalance', [requireAddress(address), 'latest']));
}

export async function getErc20Balance(
  tokenAddress: string,
  address: string,
  chain?: EthChain
): Promise<bigint> {
  chainOr(chain);
  const data = await ethRpc<string>('eth_call', [
    { to: requireAddress(tokenAddress), data: encodeBalanceOf(requireAddress(address)) },
    'latest',
  ]);
  return decodeUint(data);
}

/** Reads decimals + symbol for a contract (custom token add flow). */
export async function getErc20Meta(tokenAddress: string, chain?: EthChain): Promise<EthToken> {
  const c = chainOr(chain);
  const address = requireAddress(tokenAddress);
  // `decimals()` must answer: a contract without it is not an ERC-20 and its
  // amount scaling cannot be guessed. The symbol may legitimately be missing.
  const [decimalsRaw, symbolRaw] = await Promise.all([
    ethRpc<string>('eth_call', [{ to: address, data: ERC20_SELECTORS.decimals }, 'latest']),
    ethRpc<string>('eth_call', [{ to: address, data: ERC20_SELECTORS.symbol }, 'latest']).catch(
      () => '0x'
    ),
  ]);
  if (!decimalsRaw || decimalsRaw === '0x') throw new Error('Not an ERC-20 contract');
  const decimals = Number(decodeUint(decimalsRaw));
  if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('Not an ERC-20 contract');
  }
  return {
    address,
    symbol: decodeString(symbolRaw) || `${address.slice(0, 6)}…`,
    decimals,
  };
}

/**
 * Balances for the native coin and every configured token (parallel).
 *
 * A failed read is `null`, never `0`: showing zero makes "Max" empty and turns
 * an RPC outage into a false "insufficient balance" rejection.
 */
export async function loadBalances(
  address: string,
  chain?: EthChain
): Promise<EthAssetBalance[]> {
  const c = chainOr(chain);
  await assertEthChain(c);
  const owned = requireAddress(address);
  const assets = assetsOf(c);
  return Promise.all(
    assets.map(async (asset) => {
      try {
        const raw =
          asset.key === 'native'
            ? await getNativeBalance(owned, c)
            : await getErc20Balance(asset.token!.address, owned, c);
        return { asset, raw };
      } catch {
        return { asset, raw: null };
      }
    })
  );
}

/** EIP-1559 fees: base fee from the latest block plus a priority fee. */
export async function getFeeData(
  chain?: EthChain,
  preset: GasPreset = 'standard'
): Promise<EthFeeData> {
  chainOr(chain);
  const scale = PRESET_PRIORITY[preset];
  const scaled = (value: bigint): bigint => {
    const next = (value * scale.num) / scale.den;
    return next > 0n ? next : 1_000_000_000n;
  };
  try {
    const history = await ethRpc<{
      baseFeePerGas?: string[];
      reward?: string[][];
    }>('eth_feeHistory', ['0x5', 'latest', [50]]);
    const baseFees = (history.baseFeePerGas ?? []).map(fromQuantity);
    const base = baseFees.length ? baseFees[baseFees.length - 1] : 0n;
    const rewards = (history.reward ?? []).map((r) => fromQuantity(r?.[0])).filter((v) => v > 0n);
    const priority = rewards.length
      ? rewards.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[Math.floor(rewards.length / 2)]
      : 1_000_000_000n;
    if (base > 0n) {
      const tip = scaled(priority);
      return { maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip };
    }
  } catch {
    /* fall back to eth_gasPrice */
  }
  const gasPrice = fromQuantity(await ethRpc<string>('eth_gasPrice'));
  const price = gasPrice > 0n ? gasPrice : 20_000_000_000n;
  const tip = scaled(price);
  return { maxPriorityFeePerGas: tip, maxFeePerGas: tip };
}

export interface TransferRequest {
  privateKeyHex: string;
  to: string;
  /** Smallest units of the asset. */
  amount: bigint;
  chain?: EthChain;
  /** Estimate multiplied up for safety; defaults to 1.2x with a floor. */
  gasLimitOverride?: bigint;
  /** Fee preset (defaults to standard). */
  preset?: GasPreset;
  /**
   * Maximum network fee the user approved in the review sheet. The send is
   * refused when a fresh estimate (or a fee spike) exceeds it, so the amount on
   * the confirmation screen is binding.
   */
  maxFeeWei?: bigint;
}

/** The network fee moved past the reviewed maximum; re-approval is required. */
export class FeeExceedsApprovalError extends Error {
  constructor(readonly requiredWei: bigint, readonly approvedWei: bigint) {
    super('The network fee increased above the approved amount');
    this.name = 'FeeExceedsApprovalError';
  }
}

/**
 * The chain rejected `eth_estimateGas` because the transaction itself would
 * fail (a revert, a blocked token, insufficient allowance…). Nothing was
 * signed or broadcast; the UI must not send it.
 */
export class TransferWouldFailError extends Error {
  constructor(readonly reason: string) {
    super(reason ? `Transaction would fail: ${reason}` : 'Transaction would fail');
    this.name = 'TransferWouldFailError';
  }
}

/** The account cannot pay the network fee in the native coin. */
export class InsufficientNativeBalanceError extends Error {
  constructor() {
    super('Insufficient native balance for the network fee');
    this.name = 'InsufficientNativeBalanceError';
  }
}

/** The token balance is below the amount being sent. */
export class InsufficientTokenBalanceError extends Error {
  constructor() {
    super('Insufficient token balance');
    this.name = 'InsufficientTokenBalanceError';
  }
}

export interface PreparedTransfer {
  from: string;
  to: string;
  asset: EthAsset;
  amount: bigint;
  gasLimit: bigint;
  fee: EthFeeData;
  /** gasLimit × maxFeePerGas, in the native coin's smallest units. */
  maxFeeWei: bigint;
  data: string;
  /** false when the gas estimate could not be fetched (network trouble). */
  gasEstimated: boolean;
  nonce?: bigint;
}

async function prepare(
  req: TransferRequest,
  asset: EthAsset,
  data: string,
  value: bigint,
  floorGas: bigint
): Promise<PreparedTransfer> {
  const chain = chainOr(req.chain);
  const from = accountFromPrivateKey(req.privateKeyHex);
  const to = requireAddress(req.to);
  if (!isAddress(to)) throw new Error('Invalid recipient address');
  if (sameAddress(from, to)) throw new Error('Cannot send to your own address');

  const fee = await getFeeData(chain, req.preset ?? 'standard');
  let gasLimit: bigint;
  let gasEstimated = true;
  if (req.gasLimitOverride !== undefined) {
    gasLimit = req.gasLimitOverride;
  } else {
    let estimate: string | null = null;
    try {
      estimate = await ethRpc<string>('eth_estimateGas', [
        {
          from,
          to: asset.key === 'native' ? to : asset.token!.address,
          value: toQuantity(value),
          data: data || '0x',
        },
      ]);
    } catch (error) {
      // The chain says the transfer would fail: refuse before signing.
      if (isRevertError(error)) throw new TransferWouldFailError(revertReason(error));
      // A network problem is not a verdict — use the floor, but mark the fee
      // preview as unconfirmed so the user knows it is an estimate.
      gasEstimated = false;
    }
    const estimated = fromQuantity(estimate ?? '0x0');
    gasEstimated = gasEstimated && estimated > 0n;
    gasLimit = estimated > 0n ? (estimated * 12n) / 10n : floorGas;
  }
  return {
    from,
    to,
    asset,
    amount: req.amount,
    gasLimit,
    fee,
    maxFeeWei: gasLimit * fee.maxFeePerGas,
    data,
    gasEstimated,
  };
}

export async function prepareNativeTransfer(req: TransferRequest): Promise<PreparedTransfer> {
  const chain = chainOr(req.chain);
  if (req.amount <= 0n) throw new Error('Amount must be greater than zero');
  return prepare(req, nativeAsset(chain), '', req.amount, 21000n);
}

export async function prepareTokenTransfer(req: TransferRequest & { token: EthToken }): Promise<PreparedTransfer> {
  if (req.amount <= 0n) throw new Error('Amount must be greater than zero');
  const asset = tokenAsset(req.token);
  return prepare(
    req,
    asset,
    encodeTransfer(requireAddress(req.to), req.amount),
    0n,
    65000n
  );
}

/** Pending nonce (includes transactions not yet mined). */
export async function getPendingNonce(address: string, chain?: EthChain): Promise<bigint> {
  chainOr(chain);
  return fromQuantity(
    await ethRpc<string>('eth_getTransactionCount', [requireAddress(address), 'pending'])
  );
}

/**
 * Mined nonce (the next nonce the account can use on chain).
 *
 * Distinct from the pending nonce on purpose: a transaction still in the
 * mempool raises the pending count immediately, but only a *mined* nonce above
 * a pending row's nonce proves that row can never be included.
 */
export async function getMinedNonce(address: string, chain?: EthChain): Promise<bigint> {
  chainOr(chain);
  return fromQuantity(
    await ethRpc<string>('eth_getTransactionCount', [requireAddress(address), 'latest'])
  );
}

async function broadcast(
  prepared: PreparedTransfer,
  privateKeyHex: string,
  chain: EthChain
): Promise<TransferResult> {
  const nonce = prepared.nonce ?? (await getPendingNonce(prepared.from, chain));
  const tx: Eip1559TxParams = {
    chainId: BigInt(chain.chainId),
    nonce,
    maxPriorityFeePerGas: prepared.fee.maxPriorityFeePerGas,
    maxFeePerGas: prepared.fee.maxFeePerGas,
    gasLimit: prepared.gasLimit,
    to: prepared.asset.key === 'native' ? prepared.to : prepared.asset.token!.address,
    value: prepared.asset.key === 'native' ? prepared.amount : 0n,
    data: prepared.data,
  };
  const signed = signEip1559(tx, hexToBytes(stripHexPrefix(privateKeyHex)));
  const hash = await ethRpc<string>('eth_sendRawTransaction', [signed.raw]);
  return {
    hash,
    from: signed.from,
    nonce,
    gasLimit: prepared.gasLimit,
    maxFeePerGas: prepared.fee.maxFeePerGas,
    maxPriorityFeePerGas: prepared.fee.maxPriorityFeePerGas,
  };
}

function assertApprovedFee(prepared: PreparedTransfer, approved?: bigint): void {
  if (approved !== undefined && prepared.maxFeeWei > approved) {
    throw new FeeExceedsApprovalError(prepared.maxFeeWei, approved);
  }
}

export async function sendNativeTransfer(req: TransferRequest): Promise<TransferResult> {
  const chain = chainOr(req.chain);
  await assertEthChain(chain);
  const prepared = await prepareNativeTransfer({ ...req, chain });
  assertApprovedFee(prepared, req.maxFeeWei);
  const native = await getNativeBalance(prepared.from, chain);
  if (req.amount + prepared.maxFeeWei > native) throw new InsufficientNativeBalanceError();
  return broadcast(prepared, req.privateKeyHex, chain);
}

export async function sendTokenTransfer(
  req: TransferRequest & { token: EthToken }
): Promise<TransferResult> {
  const chain = chainOr(req.chain);
  await assertEthChain(chain);
  const prepared = await prepareTokenTransfer({ ...req, chain });
  assertApprovedFee(prepared, req.maxFeeWei);
  const gasBalance = await getNativeBalance(prepared.from, chain);
  if (prepared.maxFeeWei > gasBalance) throw new InsufficientNativeBalanceError();
  const tokenBalance = await getErc20Balance(req.token.address, prepared.from, chain);
  if (req.amount > tokenBalance) throw new InsufficientTokenBalanceError();
  return broadcast(prepared, req.privateKeyHex, chain);
}

/**
 * Broadcasts a Speed up / Cancel replacement: the same nonce and target as the
 * pending transaction, at new fees. The caller has already decided the
 * replacement is safe; this only checks the approved fee and gas balance.
 */
export interface ReplacementRequest {
  privateKeyHex: string;
  chain?: EthChain;
  nonce: bigint;
  /** Actual transaction target (token contract for ERC-20, else recipient). */
  to: string;
  value: bigint;
  data?: string;
  gasLimit: bigint;
  fee: EthFeeData;
  maxFeeWei?: bigint;
}

export async function sendReplacement(req: ReplacementRequest): Promise<TransferResult> {
  const chain = chainOr(req.chain);
  await assertEthChain(chain);
  const from = accountFromPrivateKey(req.privateKeyHex);
  const to = requireAddress(req.to);
  const prepared: PreparedTransfer = {
    from,
    to,
    // `to` is already the actual transaction target; a native value is only
    // present for a native speed-up or a cancel (0 to self).
    asset: nativeAsset(chain),
    amount: req.value,
    gasLimit: req.gasLimit,
    fee: req.fee,
    maxFeeWei: req.gasLimit * req.fee.maxFeePerGas,
    data: req.data ?? '',
    gasEstimated: true,
    nonce: req.nonce,
  };
  assertApprovedFee(prepared, req.maxFeeWei);
  const native = await getNativeBalance(from, chain);
  if (req.value + prepared.maxFeeWei > native) {
    throw new InsufficientNativeBalanceError();
  }
  return broadcast(prepared, req.privateKeyHex, chain);
}

/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface IncomingTransfer {
  hash: string;
  blockNumber: number;
  logIndex: number;
  token: EthToken;
  from: string;
  to: string;
  amount: bigint;
}

/** Result of a bounded log scan; `incomplete` means some chunk failed. */
export interface IncomingTransferScan {
  rows: IncomingTransfer[];
  incomplete: boolean;
}

/**
 * Short-lived, per-process log cache. Public RPCs rate-limit `eth_getLogs`, and
 * the activity watcher + the overview used to rescan the whole 50k-block window
 * every minute. A second read now only covers the blocks after the last scan
 * (minus a reorg buffer). Reset on a fresh process, so a restart re-baselines.
 */
interface TransferCacheEntry {
  head: number;
  rows: IncomingTransfer[];
}

const REORG_BUFFER_BLOCKS = 12;
const transferCache = new Map<string, TransferCacheEntry>();

/** Test/settings hook: forget cached scans (e.g. after changing the token list). */
export function resetIncomingTransferCache(): void {
  transferCache.clear();
}

/**
 * Incoming ERC-20 deposits: `eth_getLogs` for Transfer events addressed to the
 * account, newest first. Native-coin deposits cannot be found this way — they
 * need a full block indexer — so the list covers tokens only (the screen says
 * so). The scan is bounded to the recent window: public RPCs cap the block
 * range per call, and the wallet has no indexer of its own yet.
 *
 * Only contracts in the token list are reported: an unknown contract controls
 * its own `symbol()`, so trusting it would let a scam token masquerade as USDT.
 */
export async function getIncomingTokenTransfers(
  address: string,
  chain?: EthChain,
  opts: { lookbackBlocks?: number; chunkBlocks?: number } = {}
): Promise<IncomingTransferScan> {
  const c = chainOr(chain);
  const to = requireAddress(address);
  const tokens = getEthTokens(c);
  const topicTo = `0x${'0'.repeat(24)}${stripHexPrefix(to).toLowerCase()}`;
  const latest = Number(fromQuantity(await ethRpc<string>('eth_blockNumber')));
  const lookback = opts.lookbackBlocks ?? 50_000;
  const chunk = opts.chunkBlocks ?? 2_000;
  // A caller asking for a specific window gets an uncached scan; the default
  // path (watcher / overview) is incremental.
  const useCache = opts.lookbackBlocks === undefined && opts.chunkBlocks === undefined;
  const cacheKey = [
    String(c.chainId),
    stripHexPrefix(to).toLowerCase(),
    ...tokens.map((t) => `${t.address.toLowerCase()}:${t.decimals}`).sort(),
  ].join('|');
  const cached = useCache ? transferCache.get(cacheKey) : undefined;
  if (cached && latest <= cached.head) {
    return { rows: [...cached.rows], incomplete: false };
  }
  // Re-scan a short tail so a recent reorg can be folded in without re-reading
  // the whole window. Rows are deduped by tx hash + log index.
  const from = cached
    ? Math.max(0, cached.head - REORG_BUFFER_BLOCKS + 1)
    : Math.max(0, latest - lookback);

  const ranges: Array<[number, number]> = [];
  for (let start = from; start <= latest; start += chunk) {
    ranges.push([start, Math.min(latest, start + chunk - 1)]);
  }

  type Log = {
    address: string;
    topics: string[];
    data: string;
    blockNumber: string;
    transactionHash: string;
    logIndex: string;
  };
  const logs: Log[] = [];
  let incomplete = false;
  // Sequential in small batches: public endpoints rate-limit bursts of getLogs.
  for (let i = 0; i < ranges.length; i += 4) {
    const batch = ranges.slice(i, i + 4).map(([a, b]) =>
      ethRpc<Log[]>('eth_getLogs', [
        {
          fromBlock: toQuantity(a),
          toBlock: toQuantity(b),
          topics: [TRANSFER_TOPIC, null, topicTo],
        },
      ]).catch(() => {
        incomplete = true;
        return [] as Log[];
      })
    );
    for (const part of await Promise.all(batch)) logs.push(...part);
  }

  const seen = new Set<string>();
  const out: IncomingTransfer[] = cached ? [...cached.rows] : [];
  for (const row of out) seen.add(`${row.hash}:${row.logIndex}`);
  for (const log of logs) {
    // Overlapping/duplicated ranges must not list the same transfer twice.
    const key = `${log.transactionHash}:${log.logIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Transfer(address,address,uint256): the value is the only data word.
    const amount = decodeUint(log.data);
    if (amount <= 0n) continue;
    const tokenAddress = (() => {
      try {
        return requireAddress(log.address);
      } catch {
        return '';
      }
    })();
    const token = tokenAddress ? knownTokenFor(tokenAddress, tokens) : undefined;
    // Unknown contracts are dropped without ever asking for their metadata.
    if (!token) continue;
    const fromTopic = log.topics?.[1] ?? '';
    const from = `0x${fromTopic.slice(26)}`;
    // A self-transfer (same sender and recipient) is one outgoing transaction,
    // not a deposit; counting it listed the user's own send as incoming.
    if (sameAddress(from, to)) continue;
    out.push({
      hash: log.transactionHash,
      blockNumber: Number(fromQuantity(log.blockNumber)),
      logIndex: Number(fromQuantity(log.logIndex)),
      token,
      from,
      to,
      amount,
    });
  }
  out.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
  const floor = Math.max(0, latest - lookback);
  const rows = out.filter((row) => row.blockNumber >= floor);
  if (useCache && !incomplete) {
    transferCache.set(cacheKey, { head: latest, rows });
  }
  return { rows, incomplete };
}

/** One row in the Deposits card, from either the logs scan or the index. */
export interface DepositRow {
  kind: 'native' | 'token';
  hash: string;
  blockNumber: number;
  /** Position inside the block (ERC-20 logs; absent for index rows). */
  logIndex?: number;
  symbol: string;
  decimals: number;
  amount: bigint;
  from: string;
}

export interface DepositScan {
  rows: DepositRow[];
  /** At least one history source could not be read fully. */
  incomplete: boolean;
  /**
   * Why a source failed. `getIncomingDeposits` deliberately never throws (a
   * missing index still shows token deposits), so this is how the screen learns
   * the actual reason and can offer a Retry. An absent field means that source
   * read fully.
   */
  errors: { tokens?: string; native?: string };
}

interface IndexItem {
  hash?: string;
  value?: string;
  block_number?: number | string;
  status?: string;
  from?: { hash?: string | null } | null;
  to?: { hash?: string | null } | null;
}

/** How far below the lower of the two heads the chain probe sits. */
const INDEX_CHAIN_CONFIRMATIONS = 12;

/**
 * Ask a Blockscout-compatible index whether it serves the selected chain
 * (`null` = could not prove either way).
 *
 * The probe must be a block **both** sides have. Comparing our head with the
 * index (`GET /blocks/{our-head}`) was wrong in every direction: a lagging
 * index usually has not indexed the head (false "unknown"), a reorg at the tip
 * can replace it (false mismatch), and a shorter Sepolia index never has a
 * mainnet head at all — so a mainnet RPC paired with a Sepolia index was never
 * caught and Sepolia transfers were shown as mainnet deposits.
 *
 * Instead read the index's own head (`GET {base}/blocks`) to bound a probe a
 * few confirmations below the lower of the two heads, then compare that block's
 * hash on both sides. Either side may be the one that is behind; both have the
 * probe. An index without the listing endpoint, or one that cannot serve the
 * probe, is "unknown", never a mismatch.
 */
async function indexServesChain(
  base: string,
  timeoutMs: number
): Promise<boolean | null> {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  let head: { number?: string; hash?: string } | null = null;
  try {
    head = await ethRpc<{ number?: string; hash?: string } | null>(
      'eth_getBlockByNumber',
      ['latest', false],
      { timeoutMs: remaining() }
    );
  } catch {
    return null;
  }
  if (!head?.number || !head.hash) return null;
  const headNumber = Number(fromQuantity(head.number));
  if (!Number.isFinite(headNumber) || headNumber < 0) return null;

  // The index's own tip bounds a height it is known to have. Blockscout v2
  // lists latest blocks newest first; any finite height in the page works.
  let indexHead = Number.NaN;
  try {
    const res = await fetchWithTimeout(`${base}/blocks`, { method: 'GET' }, remaining());
    if (!res.ok) return null;
    const body = (await res.json()) as { items?: Array<{ height?: unknown }> };
    for (const item of body.items ?? []) {
      const height = Number(item?.height);
      if (Number.isFinite(height) && height >= 0 && (!(indexHead >= 0) || height > indexHead)) {
        indexHead = height;
      }
    }
  } catch {
    return null;
  }
  if (!Number.isFinite(indexHead) || indexHead < 0) return null;

  // A block both heads are past, so neither a lagging index nor a reorg at the
  // tip can turn a correct index into a mismatch.
  const probe = Math.max(
    0,
    Math.min(headNumber, indexHead) - INDEX_CHAIN_CONFIRMATIONS
  );

  let indexHash: string | null = null;
  try {
    const res = await fetchWithTimeout(`${base}/blocks/${probe}`, { method: 'GET' }, remaining());
    if (!res.ok) return null;
    const body = (await res.json()) as { hash?: unknown };
    if (typeof body?.hash === 'string') indexHash = body.hash;
  } catch {
    return null;
  }
  if (!indexHash) return null;

  let ourBlock: { hash?: string } | null = null;
  try {
    ourBlock = await ethRpc<{ hash?: string } | null>(
      'eth_getBlockByNumber',
      [toQuantity(probe), false],
      { timeoutMs: remaining() }
    );
  } catch {
    return null;
  }
  if (!ourBlock?.hash) return null;
  return (
    stripHexPrefix(indexHash).toLowerCase() === stripHexPrefix(ourBlock.hash).toLowerCase()
  );
}

const INDEX_TIMEOUT_MS = 15_000;

/**
 * Native-coin deposits. A JSON-RPC node cannot answer "list the transfers to
 * this address", so this reads the Blockscout-compatible address index through
 * our `/ethindex` proxy (provider URL stays server-side). Failed/reverted
 * transactions are skipped — nothing moved.
 *
 * The read is time-boxed and refuses history from an index that explicitly
 * serves a different chain; otherwise a misconfigured Sepolia index could show
 * mainnet transfers (or nothing) without any error.
 */
export async function getIncomingNativeTransfers(
  address: string,
  chain?: EthChain,
  limit = 25,
  opts: { timeoutMs?: number } = {}
): Promise<DepositRow[]> {
  const c = chainOr(chain);
  const base = ethIndexUrl(c);
  if (!base) return [];
  const timeoutMs = opts.timeoutMs ?? INDEX_TIMEOUT_MS;
  const startedAt = Date.now();
  // One budget for the whole read: a hanging chain probe must not add its own
  // deadline on top of the address read.
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  const account = requireAddress(address);
  const served = await indexServesChain(base, Math.min(remainingMs(), 5000));
  if (served === false) {
    throw new Error(
      `Ethereum index serves a different chain than ${c.name} (${c.chainId})`
    );
  }
  const res = await fetchWithTimeout(
    `${base}/addresses/${account}/transactions?filter=to`,
    { method: 'GET' },
    remainingMs()
  );
  if (!res.ok) throw new Error(`Ethereum index HTTP ${res.status}`);
  const body = (await res.json()) as { items?: IndexItem[] };
  const rows: DepositRow[] = [];
  for (const item of body.items ?? []) {
    if (!item?.hash || (item.status && item.status !== 'ok')) continue;
    let amount: bigint;
    try {
      amount = BigInt(item.value ?? '0');
    } catch {
      continue;
    }
    if (amount <= 0n) continue;
    // The index returns 0x-prefixed hashes; compare without the prefix.
    const to = item.to?.hash;
    if (to && stripHexPrefix(to).toLowerCase() !== stripHexPrefix(account).toLowerCase()) continue;
    // A transfer from this same account is a withdrawal/internal move, not a
    // deposit (the index filter is `to`, which includes self-sends).
    if (item.from?.hash && sameAddress(item.from.hash, account)) continue;
    rows.push({
      kind: 'native',
      hash: item.hash,
      blockNumber: Number(item.block_number ?? 0),
      symbol: c.nativeSymbol,
      decimals: ETH_DECIMALS,
      amount,
      from: item.from?.hash ?? '',
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * Deposits for the screen: native transfers from the index plus ERC-20
 * `Transfer` logs, newest first. Each source fails independently — a missing
 * index still shows token deposits, and vice versa — but the failed source is
 * reported (its reason, not just a generic "incomplete") so the card can say
 * what happened and offer a Retry.
 */
export async function getIncomingDeposits(
  address: string,
  chain?: EthChain
): Promise<DepositScan> {
  const c = chainOr(chain);
  const [tokens, native] = await Promise.allSettled([
    getIncomingTokenTransfers(address, c),
    getIncomingNativeTransfers(address, c),
  ]);
  const rows: DepositRow[] = [];
  const errors: DepositScan['errors'] = {};
  let incomplete = false;
  const reason = (error: unknown): string => {
    const message = (error as Error | undefined)?.message;
    return typeof message === 'string' && message.trim() ? message : 'Unknown error';
  };
  if (tokens.status === 'fulfilled') {
    incomplete = incomplete || tokens.value.incomplete;
    for (const t of tokens.value.rows) {
      rows.push({
        kind: 'token',
        hash: t.hash,
        blockNumber: t.blockNumber,
        logIndex: t.logIndex,
        symbol: t.token.symbol,
        decimals: t.token.decimals,
        amount: t.amount,
        from: t.from,
      });
    }
  } else {
    incomplete = true;
    errors.tokens = reason(tokens.reason);
  }
  if (native.status === 'fulfilled') {
    rows.push(...native.value);
  } else {
    incomplete = true;
    errors.native = reason(native.reason);
  }
  rows.sort(
    (a, b) =>
      b.blockNumber - a.blockNumber ||
      (b.logIndex ?? -1) - (a.logIndex ?? -1)
  );
  return { rows, incomplete, errors };
}

/** Current block height, for "N confirmations" labels. */
export async function getBlockNumber(chain?: EthChain): Promise<number> {
  chainOr(chain);
  return Number(fromQuantity(await ethRpc<string>('eth_blockNumber')));
}

/** Receipt status, or null while the transaction is still pending. */
export async function getTransactionReceipt(
  hash: string,
  chain?: EthChain
): Promise<EthReceipt | null> {
  chainOr(chain);
  const receipt = await ethRpc<{
    status?: string;
    blockNumber?: string;
    transactionHash: string;
  } | null>('eth_getTransactionReceipt', [hash]);
  if (!receipt) return null;
  return {
    status: fromQuantity(receipt.status) === 1n ? 'success' : 'failed',
    blockNumber: receipt.blockNumber ? Number(fromQuantity(receipt.blockNumber)) : undefined,
    transactionHash: receipt.transactionHash,
  };
}

/** Polls the receipt; resolves null on timeout (still pending). */
export async function waitForReceipt(
  hash: string,
  chain?: EthChain,
  opts: { attempts?: number; intervalMs?: number } = {}
): Promise<EthReceipt | null> {
  const attempts = opts.attempts ?? 30;
  const interval = opts.intervalMs ?? 4000;
  for (let i = 0; i < attempts; i++) {
    try {
      const receipt = await getTransactionReceipt(hash, chain);
      if (receipt) return receipt;
    } catch {
      /* transient RPC error — keep polling */
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, interval));
  }
  return null;
}
