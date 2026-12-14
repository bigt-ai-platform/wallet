/**
 * Quote-token discovery for issuer-backed stablecoins.
 *
 * Spot used to find its quote (USDT, CNY…) by **symbol**, taking the first
 * exact name match across the L0 index and the L1 token index. A token that is
 * merely *named* `USDT` therefore satisfied the market, while redemption
 * correctly demands the issuer's canonical `l1TokenId`: trading into the
 * impostor produced a balance the redeem card refuses to accept.
 *
 * The issuer publishes `l1TokenId` on `/assets`, so for every issuer-backed
 * symbol the quote is resolved **by id only**. When the canonical token is not
 * listed, the market is left out instead of silently falling back to a
 * same-named token.
 */

export interface QuoteTokenRef {
  tokenid: string;
  tokenname: string;
  /** Optional here (token indexes omit it): discovery defaults it to 0. */
  decimals?: number;
}

/**
 * Symbols the wallet can only hold as an issuer-backed token (the redeem flow
 * in `app/deposit.tsx` / `services/redeemIntent.ts` is hardcoded to `usdt`).
 * A market in one of these must **never** fall back to a same-named token —
 * not even when the issuer is unreachable, because that is exactly when an
 * impostor would look like the real thing.
 */
export const ISSUER_BACKED_SYMBOLS = ['USDT', 'USD', 'HKD', 'GOLD'] as const;

export function isIssuerBackedSymbol(symbol: string, extra: readonly string[] = []): boolean {
  const want = symbol.trim().toUpperCase();
  return [...ISSUER_BACKED_SYMBOLS, ...extra].some((entry) => entry.trim().toUpperCase() === want);
}

/** The slice of an issuer asset list this module needs. */
export interface IssuerTokenId {
  assetId: string;
  symbol?: string;
  l1TokenId?: string;
}

/**
 * The canonical id for one rail, keyed by its **stable asset id** (the same key
 * redemption uses). A same-named token can never win: a symbol is used only
 * when no row carries that asset id *and* exactly one publisher claims it.
 */
export function canonicalTokenId(
  assets: IssuerTokenId[],
  query: { assetId: string; symbol?: string },
): string | undefined {
  const wanted = query.assetId.trim().toLowerCase();
  const byId = assets.filter((asset) => (
    asset.assetId.trim().toLowerCase() === wanted && !!asset.l1TokenId?.trim()
  ));
  if (byId.length > 0) return byId[0]!.l1TokenId!.trim();
  if (isIssuerBackedSymbol(wanted)) return undefined;
  const symbol = (query.symbol ?? '').trim().toUpperCase();
  if (!symbol) return undefined;
  const bySymbol = assets.filter((asset) => (
    (asset.symbol ?? '').trim().toUpperCase() === symbol && !!asset.l1TokenId?.trim()
  ));
  // Two publishers for one symbol: the identity is ambiguous, so do not pick.
  return bySymbol.length === 1 ? bySymbol[0]!.l1TokenId!.trim() : undefined;
}

/** symbol (upper-case) → canonical L1 token id, resolved by asset id. */
export function issuerTokenIdsBySymbol(assets: IssuerTokenId[]): Record<string, string> {
  const symbols = new Set<string>();
  for (const asset of assets) {
    for (const label of [asset.symbol, asset.assetId]) {
      const symbol = (label ?? '').trim().toUpperCase();
      if (symbol) symbols.add(symbol);
    }
  }
  const out: Record<string, string> = {};
  for (const symbol of symbols) {
    // The asset id is the stable identity; the symbol is only a display label.
    const id = canonicalTokenId(assets, { assetId: symbol, symbol });
    if (id) out[symbol] = id;
  }
  return out;
}

/**
 * Resolve one symbol. With `requireCanonical` there is **no** name fallback: an
 * unknown canonical token means "market unavailable", never "use whatever is
 * called USDT". A known canonical id is always resolved by id.
 */
export async function resolveQuoteToken(input: {
  symbol: string;
  canonicalId?: string;
  requireCanonical?: boolean;
  findById: (tokenid: string) => Promise<QuoteTokenRef | undefined>;
  findByName: (symbol: string) => Promise<QuoteTokenRef | undefined>;
}): Promise<QuoteTokenRef | undefined> {
  if (input.canonicalId) return input.findById(input.canonicalId);
  if (input.requireCanonical) return undefined;
  return input.findByName(input.symbol);
}

/**
 * Discover the quote list in `symbols` order. `tokenname` is the market label
 * (the symbol the user knows), `tokenid` the resolved token.
 */
export async function discoverIssuerQuotes(input: {
  symbols: string[];
  loadIssuerAssets: () => Promise<IssuerTokenId[]>;
  findById: (tokenid: string) => Promise<QuoteTokenRef | undefined>;
  findByName: (symbol: string) => Promise<QuoteTokenRef | undefined>;
  /** Extra symbols that may only resolve by their canonical token id. */
  requireIssuerId?: readonly string[];
}): Promise<QuoteTokenRef[]> {
  let canonical: Record<string, string> = {};
  let issuerAnswered = false;
  try {
    canonical = issuerTokenIdsBySymbol(await input.loadIssuerAssets());
    issuerAnswered = true;
  } catch {
    // Issuer unreachable. Non-issuer quotes may still resolve by name; an
    // issuer-backed symbol must be omitted rather than bound to an impostor.
  }
  const found: QuoteTokenRef[] = [];
  for (const symbol of input.symbols) {
    const mustBeIssuer = isIssuerBackedSymbol(symbol, input.requireIssuerId);
    if (!issuerAnswered && mustBeIssuer) continue;
    let token: QuoteTokenRef | undefined;
    try {
      token = await resolveQuoteToken({
        symbol,
        ...(canonical[symbol.trim().toUpperCase()]
          ? { canonicalId: canonical[symbol.trim().toUpperCase()] }
          : {}),
        requireCanonical: mustBeIssuer,
        findById: input.findById,
        findByName: input.findByName,
      });
    } catch {
      // Try the next symbol; one chain/provider being unavailable is not fatal.
    }
    if (!token?.tokenid) continue;
    if (found.some((entry) => entry.tokenid === token.tokenid)) continue;
    found.push({ tokenid: token.tokenid, tokenname: symbol, decimals: token.decimals ?? 0 });
  }
  return found;
}
