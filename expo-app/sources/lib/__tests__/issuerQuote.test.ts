import { describe, expect, it, vi } from 'vitest';
import {
  canonicalTokenId, discoverIssuerQuotes, issuerTokenIdsBySymbol, resolveQuoteToken,
} from '../issuerQuote';

const USDT_CANONICAL = 'aa11'.repeat(20);
const USDT_IMPOSTOR = 'bb22'.repeat(20);
const CNY = 'cc33'.repeat(20);

const token = (tokenid: string, decimals = 6) => ({ tokenid, tokenname: 'x', decimals });

describe('issuer quote tokens', () => {
  it('maps the issuer symbol and asset id to the canonical token id', () => {
    expect(issuerTokenIdsBySymbol([
      { assetId: 'usdt', symbol: 'USDT', l1TokenId: USDT_CANONICAL },
      // A second publisher must not override the first.
      { assetId: 'usdt2', symbol: 'USDT', l1TokenId: USDT_IMPOSTOR },
      { assetId: 'hkd', symbol: 'HKD' },
    ])).toEqual({ USDT: USDT_CANONICAL, USDT2: USDT_IMPOSTOR });
  });

  it('resolves the stable asset id regardless of catalog order', () => {
    // The same-named row is listed FIRST: asset-id resolution must still win.
    const impostorFirst = [
      { assetId: 'usdt2', symbol: 'USDT', l1TokenId: USDT_IMPOSTOR },
      { assetId: 'usdt', symbol: 'USDT', l1TokenId: USDT_CANONICAL },
    ];
    expect(issuerTokenIdsBySymbol(impostorFirst).USDT).toBe(USDT_CANONICAL);
    expect(issuerTokenIdsBySymbol([...impostorFirst].reverse()).USDT).toBe(USDT_CANONICAL);
    // Redemption uses the same lookup, so both screens agree.
    expect(canonicalTokenId(impostorFirst, { assetId: 'usdt', symbol: 'USDT' }))
      .toBe(USDT_CANONICAL);
    expect(canonicalTokenId([...impostorFirst].reverse(), { assetId: 'usdt', symbol: 'USDT' }))
      .toBe(USDT_CANONICAL);
  });

  it('never guesses when a symbol has no single publisher', () => {
    // No row carries the asset id `usdt`; two rows claim the symbol: ambiguous.
    const ambiguous = [
      { assetId: 'x1', symbol: 'USDT', l1TokenId: USDT_IMPOSTOR },
      { assetId: 'x2', symbol: 'USDT', l1TokenId: 'ee55' },
    ];
    expect(canonicalTokenId(ambiguous, { assetId: 'usdt', symbol: 'USDT' })).toBeUndefined();
    expect(issuerTokenIdsBySymbol(ambiguous).USDT).toBeUndefined();
  });

  it('never falls back to a same-named token for an issuer-backed symbol', async () => {
    const findByName = vi.fn(async () => token(USDT_IMPOSTOR));
    const findById = vi.fn(async (id: string) => (id === USDT_CANONICAL ? token(id) : undefined));
    // Canonical token is listed: it wins.
    expect(await resolveQuoteToken({
      symbol: 'USDT', canonicalId: USDT_CANONICAL, findById, findByName,
    })).toEqual(token(USDT_CANONICAL));
    expect(findByName).not.toHaveBeenCalled();

    // Canonical token is missing: the market is unavailable, not the impostor.
    expect(await resolveQuoteToken({
      symbol: 'USDT', canonicalId: 'dd44', findById, findByName,
    })).toBeUndefined();
    expect(findByName).not.toHaveBeenCalled();

    // No canonical id at all: an issuer-backed symbol still refuses the name.
    expect(await resolveQuoteToken({
      symbol: 'USDT', requireCanonical: true, findById, findByName,
    })).toBeUndefined();
    expect(findByName).not.toHaveBeenCalled();

    // A symbol the issuer does not publish still resolves by name (CNY).
    expect(await resolveQuoteToken({ symbol: 'CNY', findById, findByName }))
      .toEqual(token(USDT_IMPOSTOR));
  });

  it('drops an unresolvable issuer quote and keeps the name-based ones', async () => {
    const quotes = await discoverIssuerQuotes({
      symbols: ['USDT', 'CNY'],
      loadIssuerAssets: async () => [
        { assetId: 'usdt', symbol: 'USDT', l1TokenId: USDT_CANONICAL },
      ],
      findById: async (id) => (id === USDT_CANONICAL ? undefined : token(id)),
      findByName: async (symbol) => (symbol === 'CNY' ? token(CNY, 2) : token(USDT_IMPOSTOR)),
    });
    expect(quotes).toEqual([{ tokenid: CNY, tokenname: 'CNY', decimals: 2 }]);
  });

  it('omits an issuer-backed quote when the issuer is unreachable', async () => {
    // An outage is exactly when a same-named token would pass for the real one:
    // USDT must be omitted, never resolved by name.
    const quotes = await discoverIssuerQuotes({
      symbols: ['USDT', 'CNY'],
      loadIssuerAssets: async () => { throw new Error('issuer down'); },
      findById: async () => undefined,
      findByName: async (symbol) => (symbol === 'USDT' ? token(USDT_IMPOSTOR) : token(CNY)),
    });
    expect(quotes.map((q) => q.tokenid)).toEqual([CNY]);
  });

  it('dedupes quotes when the issuer answers without a token id for USDT', async () => {
    // The issuer answered, but publishes no l1TokenId: still no name fallback.
    const quotes = await discoverIssuerQuotes({
      symbols: ['USDT', 'USDT', 'CNY'],
      loadIssuerAssets: async () => [{ assetId: 'usdt', symbol: 'USDT' }],
      findById: async () => undefined,
      findByName: async (symbol) => (symbol === 'USDT' ? token(USDT_IMPOSTOR) : token(CNY)),
    });
    expect(quotes.map((q) => q.tokenid)).toEqual([CNY]);
  });
});
