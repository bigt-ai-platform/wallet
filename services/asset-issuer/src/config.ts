/**
 * Asset configuration for the issuer service.
 *
 * Must stay in step with `expo-app/sources/lib/externalAssets.ts` (`id`,
 * `decimals`, enabled). The service does not import the app registry: this is
 * the server-side authority, and the app validates whatever the catalog returns.
 *
 * `externalDecimals` is the scale the *external* asset arrives in (ETH 18,
 * USDC 6, gold bars 6…). `l1Decimals` is always 6 for a listed asset — the
 * `long` order fields make 18 unusable and the wallet uses one constant.
 * Conversion dust is tracked, never dropped.
 */

import { Address, MainNetParams, TestParams } from 'bigt-ai-ts';

/** How value enters custody for this asset. */
export type DepositKind = 'bank' | 'vault' | 'evm' | 'l1';

/**
 * One explicit EVM/ERC-20 deposit source on an asset.
 *
 * An ERC-20 transfer carries no memo, so attribution is the **destination
 * address**: `depositAddressMode: 'per-user'` is required. The same asset can
 * have a bank rail plus one or more ERC-20 rails (for example USD-X funded by
 * bank USD or by USDC on Ethereum); every source credits the same reserve and
 * mints the same L1 token.
 */
export interface EvmDepositSource {
  kind: 'evm';
  /** ERC-20 contract to watch (20-byte hex). Pin the chain's canonical token. */
  contract: string;
  depositAddressMode: 'per-user' | 'static';
  /** Display label for the rail, e.g. `USDC (Ethereum)`. */
  label?: string;
  /** Shared destination for `static` (not creditable without mapAccount). */
  depositAddress?: string;
  /** Sweep/omnibus address for per-user deposits of this ERC-20. */
  custodyAddress?: string;
  /** Override the service-level `DEPOSIT_XPUB` for this rail. */
  depositXpub?: string;
  depositXpubPath?: string;
}

/** Non-EVM deposit rail marker (details live in the bank/vault runbook). */
export interface NonEvmDepositSource {
  kind: Exclude<DepositKind, 'evm'>;
}

export type DepositSource = EvmDepositSource | NonEvmDepositSource;

/** EVM source with the asset-level legacy fields folded in. */
export interface ResolvedEvmSource {
  contract: string;
  depositAddressMode: 'per-user' | 'static';
  label?: string;
  depositAddress?: string;
  custodyAddress?: string;
  depositXpub?: string;
  depositXpubPath?: string;
}

/**
 * EVM sources for an asset. Explicit `depositSources` win; otherwise the
 * legacy single-rail fields (`depositKind: 'evm'` + `contract`) are used so
 * existing configurations keep working unchanged.
 */
export function evmDepositSources(asset: AssetConfig): ResolvedEvmSource[] {
  if (asset.depositSources) {
    return asset.depositSources
      .filter((source): source is EvmDepositSource => source.kind === 'evm')
      .map((source) => ({
        contract: source.contract,
        depositAddressMode: source.depositAddressMode,
        ...(source.label ? { label: source.label } : {}),
        ...(source.depositAddress ? { depositAddress: source.depositAddress } : {}),
        ...(source.custodyAddress ? { custodyAddress: source.custodyAddress } : {}),
        ...(source.depositXpub ? { depositXpub: source.depositXpub } : {}),
        ...(source.depositXpubPath ? { depositXpubPath: source.depositXpubPath } : {}),
      }));
  }
  if (asset.depositKind === 'evm' && asset.contract) {
    return [{
      contract: asset.contract,
      depositAddressMode: asset.depositAddressMode ?? 'static',
      ...(asset.depositAddress ? { depositAddress: asset.depositAddress } : {}),
      ...(asset.custodyAddress ? { custodyAddress: asset.custodyAddress } : {}),
      ...(asset.depositXpub ? { depositXpub: asset.depositXpub } : {}),
      ...(asset.depositXpubPath ? { depositXpubPath: asset.depositXpubPath } : {}),
    }];
  }
  return [];
}

/** Base58check L1 address on either network (the issuer is network-agnostic here). */
function isL1Address(value: string): boolean {
  for (const params of [new MainNetParams(), new TestParams()]) {
    try {
      Address.fromBase58(params, value);
      return true;
    } catch {
      /* try the other network */
    }
  }
  return false;
}

/**
 * Optional bidirectional L1 <-> EVM bridge mode.
 *
 * A `bridge` asset is still an ordinary ERC-20 deposit asset on Ethereum, but
 * the movement is symmetric: a confirmed L1 payment of the asset's native token
 * to `l1CustodyAddress` mints the ERC-20 to the signed destination (`wrap`),
 * and an ERC-20 transfer into a per-user deposit address pays the same amount of
 * the native L1 token back to that account (`unwrap`).
 *
 * The custody address must be a dedicated L1 address the issuer controls; the
 * ERC-20 contract must be one the issuer can mint (the treasury signer holds
 * `MINTER_ROLE`). Both are operator-provisioned values, never derived.
 */
export interface BridgeConfig {
  /** Dedicated base58 L1 address that receives wrap funding. */
  l1CustodyAddress: string;
  /**
   * Ethereum chain id the issuer mints/monitors on. The wallet must be on the
   * same chain: an unwrap sent on Sepolia is invisible to a mainnet issuer,
   * and a wrapper's EVM destination would receive a mint on another chain.
   */
  chainId: number;
  /** Minimum/maximum wrap (L1 BIG -> ERC-20), smallest L1 units. */
  minWrapRaw: bigint;
  maxWrapRaw: bigint;
  /** Minimum/maximum unwrap (ERC-20 -> L1 BIG), smallest L1 units. */
  minUnwrapRaw: bigint;
  maxUnwrapRaw: bigint;
  /** Native BIG kept outside the reserve to pay L1 network fees. */
  l1FeeFloatRaw: bigint;
  /** Operator pause; when true neither direction is signed. */
  paused: boolean;
}

export interface AssetConfig {
  assetId: string;
  symbol: string;
  /** Funding rail the wallet must show for a deposit. */
  depositKind: DepositKind;
  /**
   * Additional/alternative funding rails for the same asset (e.g. bank USD +
   * USDC on Ethereum). When present it is the full source list for intake;
   * `depositKind` stays the primary UI rail.
   */
  depositSources?: DepositSource[];
  /** Free-text funding instructions (bank account, vault, custody address). */
  depositInstructions?: string;
  /** For `depositKind: 'evm'`: the custody address to send to. */
  depositAddress?: string;
  /** Memo/tag for chains that need one (not EVM; kept for shared rails). */
  depositMemo?: string;
  /** Prefix of the payment reference the user must include. */
  referencePrefix?: string;
  /** For ERC-20 deposits: the token contract to watch. */
  contract?: string;
  /** For ERC-20 deposits: the custody address that receives them. */
  custodyAddress?: string;
  /**
   * `static` (default): everyone sends to `depositAddress`/`custodyAddress`.
   * `per-user`: `/deposit-address` derives a BIP32 address per L1 account, so
   * an exchange-origin deposit can be attributed without a memo (ERC-20 has
   * none). Requires an xpub in `depositXpub` or the service's `DEPOSIT_XPUB`.
   */
  depositAddressMode?: 'static' | 'per-user';
  /** Account-level xpub used for per-user derivation (public material only). */
  depositXpub?: string;
  /** Non-hardened path below the xpub; default `0` (external chain). */
  depositXpubPath?: string;
  /** `tokenid` on L1-order (the issuer public key hex), once issued. */
  l1TokenId?: string;
  /** Multi-sign signer public keys authorized for reissuance. */
  signers?: string[];
  /** Signature threshold for reissuance (default 1). */
  signnumber?: number;
  /**
   * L1 address that receives redemption transfers (base58). It must be a
   * **dedicated** address of the issuer's `L1_ISSUER_KEY` wallet — never a mint
   * payout destination — because the verifier proves the return by finding a
   * confirmed output of the exact token/amount there. An address the key does
   * not own can never be verified and redemption stays closed.
   */
  redemptionAddress?: string;
  /** Decimals of the external observation (chain units / bank units). */
  externalDecimals: number;
  /** Decimals of the L1 token. Always 6 for a listed asset. */
  l1Decimals: number;
  /** Hard cap on total L1 supply, smallest L1 units. */
  maxSupplyRaw: bigint;
  /** Per-operation mint cap, smallest L1 units. */
  maxMintRaw: bigint;
  enabled: boolean;
  /** Optional bidirectional L1 <-> EVM bridge (see {@link BridgeConfig}). */
  bridge?: BridgeConfig;
}

export const DEFAULT_ASSETS: AssetConfig[] = [
  {
    assetId: 'usd',
    symbol: 'USD',
    depositKind: 'bank',
    depositInstructions: 'Bank transfer to the segregated USD reserve account (details issued out of band); include the reference below.',
    referencePrefix: 'USD',
    externalDecimals: 6,
    l1Decimals: 6,
    maxSupplyRaw: 10n ** 18n,
    maxMintRaw: 10n ** 12n,
    enabled: true,
  },
  {
    assetId: 'gold',
    symbol: 'GOLD',
    depositKind: 'vault',
    depositInstructions: 'Allocated-bar allocation at the vault (details issued out of band); include the reference below.',
    referencePrefix: 'GOLD',
    externalDecimals: 6,
    l1Decimals: 6,
    maxSupplyRaw: 10n ** 15n,
    maxMintRaw: 10n ** 12n,
    enabled: true,
  },
  {
    assetId: 'eth',
    symbol: 'ETH',
    depositKind: 'evm',
    depositInstructions: 'Send ETH to the custody address below on Ethereum mainnet; the token is minted after finality.',
    referencePrefix: 'ETH',
    externalDecimals: 18,
    l1Decimals: 6,
    maxSupplyRaw: 10n ** 12n,
    maxMintRaw: 10n ** 11n,
    enabled: true,
  },
];

export function assetsFromEnv(raw: string | undefined): AssetConfig[] {
  if (!raw) return DEFAULT_ASSETS;
  const parsed = JSON.parse(raw) as Array<Partial<AssetConfig> & { assetId: string }>;
  if (!Array.isArray(parsed)) throw new Error('ASSETS_JSON must be an array');
  return parsed.map((entry) => {
    if (!entry.assetId) throw new Error('ASSETS_JSON entry without assetId');
    if (entry.depositAddressMode && entry.depositAddressMode !== 'static' && entry.depositAddressMode !== 'per-user') {
      // A typo must not silently fall back to a shared address (misattribution).
      throw new Error(`ASSETS_JSON ${entry.assetId}: depositAddressMode must be static or per-user`);
    }
    // A string "false" is truthy: a typo must not silently enable/disable an
    // asset, and an unknown flag must never be guessed.
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw new Error(`ASSETS_JSON ${entry.assetId}: enabled must be a boolean`);
    }
    const bridge = entry.bridge ? parseBridge(entry.assetId, entry) : undefined;
    const depositSources = entry.depositSources
      ? parseDepositSources(entry.assetId, entry)
      : undefined;
    if (bridge && depositSources) {
      throw new Error(`ASSETS_JSON ${entry.assetId}: bridge assets cannot also set depositSources`);
    }
    if (depositSources) {
      const primary = entry.depositKind ?? 'bank';
      // `depositSources` is the full intake list; the legacy primary rail must
      // still be in it or `/payment-intents` / `/deposit-intents` would accept
      // a rail the scanner/intake does not actually implement.
      if (!depositSources.some((source) => source.kind === primary)) {
        throw new Error(
          `ASSETS_JSON ${entry.assetId}: depositSources must include the primary rail "${primary}"`,
        );
      }
    }
    return {
      assetId: entry.assetId,
      symbol: entry.symbol ?? entry.assetId.toUpperCase(),
      depositKind: entry.depositKind ?? 'bank',
      ...(depositSources ? { depositSources } : {}),
      ...(entry.depositInstructions ? { depositInstructions: entry.depositInstructions } : {}),
      ...(entry.depositAddress ? { depositAddress: entry.depositAddress } : {}),
      ...(entry.depositMemo ? { depositMemo: entry.depositMemo } : {}),
      ...(entry.referencePrefix ? { referencePrefix: entry.referencePrefix } : {}),
      ...(entry.contract ? { contract: entry.contract } : {}),
      ...(entry.custodyAddress ? { custodyAddress: entry.custodyAddress } : {}),
      ...(entry.depositAddressMode ? { depositAddressMode: entry.depositAddressMode } : {}),
      ...(entry.depositXpub ? { depositXpub: entry.depositXpub } : {}),
      ...(entry.depositXpubPath ? { depositXpubPath: entry.depositXpubPath } : {}),
      ...(entry.l1TokenId ? { l1TokenId: entry.l1TokenId } : {}),
      ...(entry.signers ? { signers: entry.signers } : {}),
      ...(entry.signnumber ? { signnumber: entry.signnumber } : {}),
      ...(entry.redemptionAddress ? { redemptionAddress: entry.redemptionAddress } : {}),
      externalDecimals: entry.externalDecimals ?? 6,
      l1Decimals: entry.l1Decimals ?? 6,
      maxSupplyRaw: BigInt(entry.maxSupplyRaw ?? '0'),
      maxMintRaw: BigInt(entry.maxMintRaw ?? '0'),
      enabled: entry.enabled ?? true,
      ...(bridge ? { bridge } : {}),
    };
  });
}

/** Validate an explicit deposit-source list. */
function parseDepositSources(
  assetId: string,
  entry: Partial<AssetConfig>,
): DepositSource[] {
  const raw = entry.depositSources as unknown;
  if (!Array.isArray(raw)) {
    throw new Error(`ASSETS_JSON ${assetId}: depositSources must be an array`);
  }
  const out: DepositSource[] = [];
  const seenContracts = new Set<string>();
  const seenNonEvm = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new Error(`ASSETS_JSON ${assetId}: depositSources entries must be objects`);
    }
    const source = item as Record<string, unknown>;
    const kind = source.kind;
    if (kind === 'bank' || kind === 'vault' || kind === 'l1') {
      if (seenNonEvm.has(kind)) {
        throw new Error(`ASSETS_JSON ${assetId}: duplicate deposit source kind ${kind}`);
      }
      seenNonEvm.add(kind);
      out.push({ kind });
      continue;
    }
    if (kind !== 'evm') {
      throw new Error(`ASSETS_JSON ${assetId}: unknown depositSources kind`);
    }
    const contract = typeof source.contract === 'string' ? source.contract.trim() : '';
    if (!/^0x[0-9a-fA-F]{40}$/.test(contract)) {
      throw new Error(`ASSETS_JSON ${assetId}: evm deposit source needs a 20-byte contract address`);
    }
    if (seenContracts.has(contract.toLowerCase())) {
      throw new Error(`ASSETS_JSON ${assetId}: duplicate evm deposit contract ${contract}`);
    }
    seenContracts.add(contract.toLowerCase());
    if (source.depositAddressMode !== 'per-user') {
      // ERC-20 has no memo: a shared address cannot attribute an exchange
      // withdrawal, so an explicit source must allocate a per-user address.
      throw new Error(
        `ASSETS_JSON ${assetId}: evm deposit source requires depositAddressMode "per-user"`,
      );
    }
    if (source.custodyAddress !== undefined
      && (typeof source.custodyAddress !== 'string'
        || !/^0x[0-9a-fA-F]{40}$/.test(source.custodyAddress))) {
      throw new Error(`ASSETS_JSON ${assetId}: evm source custodyAddress must be a 20-byte address`);
    }
    const parsed: EvmDepositSource = {
      kind: 'evm',
      contract,
      depositAddressMode: 'per-user',
      ...(typeof source.label === 'string' && source.label.trim() ? { label: source.label.trim() } : {}),
      ...(typeof source.custodyAddress === 'string' ? { custodyAddress: source.custodyAddress } : {}),
      ...(typeof source.depositXpub === 'string' ? { depositXpub: source.depositXpub } : {}),
      ...(typeof source.depositXpubPath === 'string' ? { depositXpubPath: source.depositXpubPath } : {}),
    };
    out.push(parsed);
  }
  return out;
}

function parsePositiveRaw(assetId: string, name: string, value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge.${name} must be a positive decimal string`);
  }
  return BigInt(value);
}

function parseNonNegativeRaw(assetId: string, name: string, value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge.${name} must be a non-negative decimal string`);
  }
  return BigInt(value);
}

/**
 * Validate a `bridge` block. A bridge asset is a Bigt-Ai native-token bridge
 * with exact 1:1 accounting, so a typo or a mismatched scale must fail startup
 * instead of silently minting the wrong amount.
 */
function parseBridge(assetId: string, entry: Partial<AssetConfig>): BridgeConfig {
  if (entry.depositKind !== 'evm') {
    throw new Error(`ASSETS_JSON ${assetId}: bridge requires depositKind "evm"`);
  }
  if (!entry.contract || !/^0x[0-9a-fA-F]{40}$/.test(entry.contract)) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge requires a 20-byte contract address`);
  }
  // Attribution of an ERC-20 has no memo, so a bridge must allocate one address
  // per L1 account. A shared/static address cannot say which account to pay on
  // unwrap.
  if (entry.depositAddressMode !== 'per-user') {
    throw new Error(`ASSETS_JSON ${assetId}: bridge requires depositAddressMode "per-user"`);
  }
  // The ERC-20 in a bridge's per-user addresses is unwrap backing, not a
  // deposit to consolidate. `cli sweep` skips bridge assets, but a configured
  // omnibus would still look like a sweep target and silently break the
  // supply/custody invariant; refuse it at startup.
  if (entry.custodyAddress) {
    throw new Error(
      `ASSETS_JSON ${assetId}: bridge must not set custodyAddress `
        + '(per-user addresses hold unwrap custody and the sweeper skips bridge assets)',
    );
  }
  if (entry.l1TokenId !== 'bc') {
    throw new Error(`ASSETS_JSON ${assetId}: bridge requires l1TokenId "bc" (native BIG)`);
  }
  if ((entry.externalDecimals ?? 6) !== 6 || (entry.l1Decimals ?? 6) !== 6) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge requires externalDecimals and l1Decimals to be 6`);
  }
  const raw = entry.bridge as unknown as Record<string, unknown>;
  const l1CustodyAddress = typeof raw.l1CustodyAddress === 'string' ? raw.l1CustodyAddress.trim() : '';
  // A valid base58 shape is not enough: a truncated/typo address would be
  // rendered as the wrap payment target. Verify the checksum at startup.
  if (!isL1Address(l1CustodyAddress)) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge.l1CustodyAddress must be a checksum-valid base58 L1 address`);
  }
  if (!entry.redemptionAddress || entry.redemptionAddress.trim() !== l1CustodyAddress) {
    throw new Error(
      `ASSETS_JSON ${assetId}: bridge.redemptionAddress must equal l1CustodyAddress `
        + '(the funding verifier and the published custody address must be the same key)',
    );
  }
  if (typeof raw.chainId !== 'number' || !Number.isSafeInteger(raw.chainId) || raw.chainId <= 0) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge.chainId must be a positive integer`);
  }
  const minWrapRaw = parsePositiveRaw(assetId, 'minWrapRaw', raw.minWrapRaw);
  const maxWrapRaw = parsePositiveRaw(assetId, 'maxWrapRaw', raw.maxWrapRaw);
  const minUnwrapRaw = parsePositiveRaw(assetId, 'minUnwrapRaw', raw.minUnwrapRaw);
  const maxUnwrapRaw = parsePositiveRaw(assetId, 'maxUnwrapRaw', raw.maxUnwrapRaw);
  if (minWrapRaw > maxWrapRaw || minUnwrapRaw > maxUnwrapRaw) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge minimum must not exceed maximum`);
  }
  // Pause is the safety switch: a typo ("true", 1, "yes") must fail startup,
  // never silently unpause a bridge that was meant to be stopped.
  if (typeof raw.paused !== 'boolean') {
    throw new Error(`ASSETS_JSON ${assetId}: bridge.paused must be a boolean`);
  }
  const maxMintRaw = BigInt(entry.maxMintRaw ?? '0');
  if (maxMintRaw <= 0n) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge requires a positive maxMintRaw`);
  }
  if (maxWrapRaw > maxMintRaw) {
    throw new Error(`ASSETS_JSON ${assetId}: bridge.maxWrapRaw must not exceed maxMintRaw`);
  }
  const l1FeeFloatRaw = raw.l1FeeFloatRaw === undefined
    ? 0n
    : parseNonNegativeRaw(assetId, 'l1FeeFloatRaw', raw.l1FeeFloatRaw);
  return {
    l1CustodyAddress,
    chainId: raw.chainId,
    minWrapRaw,
    maxWrapRaw,
    minUnwrapRaw,
    maxUnwrapRaw,
    l1FeeFloatRaw,
    paused: raw.paused,
  };
}

export function findAssetConfig(assets: AssetConfig[], assetId: string): AssetConfig | undefined {
  const key = assetId.trim().toLowerCase();
  return assets.find((a) => a.assetId.toLowerCase() === key);
}
