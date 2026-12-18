/**
 * Assets that can be deposited into the wallet's chains from an external
 * network. Today the bridge supports USDT on Ethereum -> the USDT token created
 * on the L1 order chain (the issuer credits it 1:1 after the deposit confirms).
 *
 * Add a network here once its issuer side exists; the screen is a coin ->
 * network -> address flow, so no UI change is needed for extra rows.
 */

export interface DepositNetwork {
  id: string;
  /** Shown in the network picker, exchange style: "Ethereum (ERC-20)". */
  name: string;
  /** EVM chain the source token lives on. */
  chain: 'mainnet' | 'sepolia';
  /** Source ERC-20 contract (empty for the native coin). */
  tokenAddress: string;
  decimals: number;
  explorer: string;
  /** Block confirmations before the deposit counts as arrived ("Expected arrival"). */
  confirmations: number;
  /**
   * Direct receive: no bridge/issuer, the user's own address is shown (native
   * ETH today). Bridged assets credit a token on another chain instead.
   */
  direct?: boolean;
}

export interface DepositAsset {
  /** Display symbol on both sides. */
  coin: string;
  name: string;
  /** Issuer asset id to call (`/deposit-address`, `/deposits`); defaults to the lowercase coin. */
  issuerAssetId?: string;
  networks: DepositNetwork[];
}

export const DEPOSIT_ASSETS: DepositAsset[] = [
  {
    coin: 'ETH',
    name: 'Ether',
    networks: [
      {
        id: 'ethereum',
        name: 'Ethereum',
        chain: 'mainnet',
        tokenAddress: '',
        decimals: 18,
        explorer: 'https://etherscan.io',
        confirmations: 12,
        direct: true,
      },
      {
        id: 'sepolia',
        name: 'Sepolia',
        chain: 'sepolia',
        tokenAddress: '',
        decimals: 18,
        explorer: 'https://sepolia.etherscan.io',
        confirmations: 12,
        direct: true,
      },
    ],
  },
  {
    coin: 'USDT',
    name: 'Tether USD',
    networks: [
      {
        id: 'ethereum',
        name: 'Ethereum (ERC-20)',
        chain: 'mainnet',
        tokenAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
        decimals: 6,
        explorer: 'https://etherscan.io',
        confirmations: 12,
      },
    ],
  },
  {
    coin: 'USDC',
    name: 'USD Coin',
    // ERC-20 USDC funds USD-X (id `usd`) on L1-order: the issuer credits 1:1
    // USDC into the USD reserve and mints USD-X to the same L1 account.
    issuerAssetId: 'usd',
    networks: [
      {
        id: 'ethereum',
        name: 'Ethereum (ERC-20)',
        chain: 'mainnet',
        tokenAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        decimals: 6,
        explorer: 'https://etherscan.io',
        confirmations: 12,
      },
    ],
  },
];

/** Issuer asset id a coin deposits into (e.g. USDC -> `usd`). */
export function issuerAssetIdFor(coin: string): string {
  return findDepositAsset(coin)?.issuerAssetId ?? coin.trim().toLowerCase();
}

export function findDepositAsset(coin: string): DepositAsset | undefined {
  return DEPOSIT_ASSETS.find((a) => a.coin === coin);
}

export function findDepositNetwork(coin: string, networkId: string): DepositNetwork | undefined {
  return findDepositAsset(coin)?.networks.find((n) => n.id === networkId);
}

/**
 * Network row for the selected EVM chain. Network ids match the chain ids
 * (`ethereum` / `sepolia`), so the overview can deep-link the deposit page to
 * the chain the user is actually on instead of always offering mainnet.
 */
export function depositNetworkIdForChain(
  coin: string,
  chainId: 'mainnet' | 'sepolia'
): string | undefined {
  return findDepositAsset(coin)?.networks.find((n) => n.chain === chainId)?.id;
}
