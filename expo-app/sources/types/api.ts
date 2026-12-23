/**
 * API Types for Bigt-Ai Network
 *
 * Type definitions for API requests and responses
 */

/**
 * Request commands
 */
export enum ReqCmd {
  SearchExchangeTokens = 'searchExchangeTokens',
  GetBalances = 'getBalances',
  GetOutputs = 'getOutputs',
  GetOutputsHistory = 'getOutputsHistory',
  OutputsOfTokenid = 'outputsOfTokenid',
  GetOutputDetail = 'getOutputDetail',
  GetUserData = 'getUserData',
  GetTokensItemList = 'getTokensItemList',
  GetMyValidTokenItemList = 'getMyValidTokenItemList',
  GetTransactionStatus = 'getTransactionStatus',
  GetTransactionsStatusByAddress = 'getTransactionsStatusByAddress',
  SubmitTransaction = 'submitTransaction',
  GetChainNumber = 'getChainNumber',
  FindBlockEvaluation = 'findBlockEvaluation',
  SearchBlockByBlockHashs = 'searchBlockByBlockHashs',
  GetBlockByHash = 'getBlockByHash',
  ProcessPegIn = 'processPegIn',
  GetBridgeInfo = 'getBridgeInfo',
}

/**
 * User data types
 */
export enum UserDataType {
  ContactInfo = 'CONTACTINFO',
  Token = 'TOKEN',
  Language = 'LANG',
  Settings = 'SETTINGS',
}

/**
 * Market price data
 */
export interface MarketPrice {
  tokenid: string;
  tokenname: string;
  price: string;
  change: string;
  executedquantity: string;
  url?: string;
  decimals?: number;
}

/**
 * Token item
 */
export interface TokenItem {
  tokenid: string;
  tokenname: string;
  tokendomain?: string;
  decimals?: number;
  description?: string;
  /** Emission index of a single `searchTokens` record (one record per issuance). */
  tokenindex?: number;
  /** Raw smallest-unit supply. `getTokensItemList` replaces the per-emission
   *  value with the token's total, summed over every emission. */
  amount?: string | number;
}

/**
 * Wallet account item (asset with balance)
 */
export interface WalletAccountItem {
  tokenid: string;
  tokenname: string;
  balance: string;
  confirmedBalance: string;
  unconfirmedBalance: string;
  decimals: number;
  /** Raw smallest-unit amount as a decimal string — `balance` is the
   *  human-formatted display string and is not `BigInt`-parseable. */
  raw?: string;
  tokendisplay?: string;
}

/**
 * Contact information
 */
export interface ContactInfo {
  name: string;
  address: string;
  memo?: string;
}

/**
 * Transaction history item
 */
export interface TransactionHistoryItem {
  txhash: string;
  tokenid: string;
  tokenname: string;
  amount: string;
  fromAddress: string;
  toAddress: string;
  time: number;
  confirmed: boolean;
  memo?: string;
}

/**
 * UTXO (Unspent Transaction Output)
 */
export interface UTXO {
  txhash: string;
  index: number;
  value: string;
  tokenid: string;
  address: string;
  confirmed: boolean;
  spendable: boolean;
  script?: string;
  tokenname?: string;
  fromaddress?: string;
  toaddress?: string;
  memo?: string;
  /** Block time in epoch seconds (present on confirmed history outputs). */
  time?: number;
  /** Chainlength of the containing block (for finalized-status display). */
  chainlength?: number;
  /** Whether this UTXO is below the chain's Casper-finalized checkpoint. */
  finalized?: boolean;
  /** Hex of the containing block (for the getOutputDetail "… more" lookup). */
  blockHashHex?: string;
  /** Hex of the transaction (outputs.hash) — the output key for detail lookup. */
  hashHex?: string;
}

/** Response of `getChainNumber`: the justified/finalized Casper checkpoints. */
export interface ChainNumberInfo {
  txReward?: any;
  justifiedBlockHash?: string;
  finalizedBlockHash?: string;
  justifiedEpoch?: number;
  finalizedEpoch?: number;
  finalizedChainLength?: number;
}

/** Response of `getOutputDetail` (per-UTXO detail + its containing block). */
export interface OutputDetail {
  output?: UTXO;
  blockHeight?: number;
  blockChainlength?: number;
  blockConfirmed?: boolean;
  blockTime?: number;
  blockHash?: string;
}

/**
 * API Response wrapper
 */
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  errorCode?: string;
}

/**
 * Get balances response
 */
export interface GetBalancesResponse {
  balances: WalletAccountItem[];
}

/**
 * Get outputs (UTXOs) response
 */
export interface GetOutputsResponse {
  outputs: UTXO[];
  /** Bounded paging metadata from `outputsOfTokenid` (newer servers). */
  hasMore?: boolean;
  nextOffset?: number;
}

/**
 * Get tokens response
 */
export interface GetTokensResponse {
  tokens: TokenItem[];
  /** `tokenid` → total supply, summed over every emission (BigInteger, so the
   *  server sends it as a JSON number/string — see `getTokenAmountMap`). */
  amountMap?: Record<string, string | number>;
}

/**
 * Get market prices response
 */
export interface GetMarketPricesResponse {
  prices: MarketPrice[];
}

/**
 * Get user data response
 */
export interface GetUserDataResponse<T> {
  data: T[];
}

/**
 * Payment request data (from QR code)
 */
export interface PaymentRequest {
  address: string;
  amount?: string;
  tokenid?: string;
  memo?: string;
}

/**
 * Market order
 */
export interface MarketOrder {
  orderid?: string;
  side: 'buy' | 'sell';
  tokenid: string;
  tokenname: string;
  baseTokenid: string;
  baseTokenname: string;
  price: string;
  amount: string;
  startTime?: number;
  endTime?: number;
  status?: 'pending' | 'active' | 'filled' | 'cancelled';
}

/**
 * Raw order money as the Java API emits it: a BigInteger serialized as a
 * decimal string (an older server may still send a JSON number). Parse with
 * `toRawOrderValue` instead of `Number` so a value above 2^53 stays exact.
 */
export type RawOrderValue = string | number;

export interface OrderRecordResponse {
  blockHashHex?: string;
  offerValue: RawOrderValue;
  offerTokenid: string;
  targetValue: RawOrderValue;
  targetTokenid: string;
  beneficiaryAddress?: string;
  validToTime?: number;
  validFromTime?: number;
  side?: 'BUY' | 'SELL';
  orderBaseToken?: string;
  price?: RawOrderValue;
  tokenDecimals?: number;
  confirmed?: boolean;
  spent?: boolean;
  time?: number;
}

export interface OrderOpenParams {
  side: 'buy' | 'sell';
  tokenId: string;
  tokenName: string;
  baseToken: string;
  price: string;
  amount: string;
  decimals: number;
  fromAddress: string;
  privateKeyHex: string;
}

export interface L1ChainConfig {
  /** Unique on-chain id of the L1 order chain (e.g. "ordermatch"). */
  chainId: string;
  name: string;
  url: string;
}

/**
 * L0 bridge info returned by the `getBridgeInfo` endpoint: the vault script a
 * peg-in must pay and whether the bridge is active.
 */
export interface BridgeInfo {
  active: boolean;
  vaultAddress: string;
  vaultScriptHex: string;
}

/**
 * On-chain transaction lifecycle status returned by the L0
 * `getTransactionStatus` endpoint.
 */
export type ChainTxStatus =
  | 'MEMPOOL'
  | 'BATCHED'
  | 'IN_BLOCK'
  | 'SOLID'
  | 'CONFIRMED'
  | 'DROPPED'
  | 'UNKNOWN';

/**
 * Normalized status used by the local payment/order tracker.
 */
export type TrackedStatus = 'pending' | 'confirmed' | 'failed' | 'cancelled';

/**
 * Response of the L0 `getTransactionStatus` endpoint.
 */
export interface TransactionStatusInfo {
  txHash: string;
  status: ChainTxStatus | string;
  blockHash?: string;
  chainlength?: number;
  address?: string;
  createdTime?: number;
  updatedTime?: number;
}

/**
 * Response of the L0 `getTransactionsStatusByAddress` endpoint.
 */
export interface GetTransactionStatusesResponse {
  transactions: TransactionStatusInfo[];
}

/**
 * Locally tracked transaction record (payment or order).
 */
export interface TrackedRecord {
  id: string;
  kind: 'payment' | 'order';
  txHash?: string;
  tokenId: string;
  tokenName: string;
  amount: string;
  decimals?: number;
  side?: 'buy' | 'sell';
  price?: string;
  baseToken?: string;
  fromAddress?: string;
  toAddress?: string;
  memo?: string;
  /** Layer the payment was submitted to: 0 = L0, 1..N = configured L1 chains. */
  layer?: number;
  status: TrackedStatus;
  statusDetail?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * L1 order data returned by the `getOrders` endpoint.
 */
export interface OrderInfo {
  blockHashHex?: string;
  offerValue: RawOrderValue;
  offerTokenid: string;
  targetValue: RawOrderValue;
  targetTokenid: string;
  beneficiaryAddress?: string;
  validToTime?: number;
  validFromTime?: number;
  side?: 'BUY' | 'SELL';
  orderBaseToken?: string;
  price?: RawOrderValue;
  tokenDecimals?: number;
  cancelPending?: boolean;
}

/**
 * Full open-order book for a market returned by the L1 `getOrders` endpoint:
 * the open orders plus the token metadata needed to scale raw price/amounts.
 */
export interface OrderBookData {
  orders: OrderInfo[];
  tokennames: Record<string, TokenItem>;
}

/** A single executed match from the L1 `getOrdersTicker` endpoint. */
export interface RecentTrade {
  price: RawOrderValue;
  executedQuantity: RawOrderValue;
  inserttime: number;
  txhash?: string;
  tokenid?: string;
  basetokenid?: string;
  lastdayprice?: RawOrderValue;
  lastdayQuantity?: RawOrderValue;
}

/** Ticker response (`getOrdersTicker`) with matches and token metadata. */
export interface OrderTickerData {
  tickers: RecentTrade[];
  tokennames: Record<string, TokenItem>;
}
