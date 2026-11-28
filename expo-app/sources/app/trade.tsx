import * as React from 'react';
import {
  View, Text, ScrollView, ActivityIndicator, TouchableOpacity,
  TextInput, Alert, RefreshControl, useWindowDimensions, Modal,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import * as Clipboard from 'expo-clipboard';
import { useWallet } from '@/state/wallet';
import { httpService } from '@/services/http';
import { orderOnLayer1 } from '@/services/transaction';
import { recordOrder } from '@/services/tracking';
import { getIssuerAssets } from '@/services/ethBridge';
import { discoverIssuerQuotes } from '@/lib/issuerQuote';
import { BC_DECIMALS, decimalsFor, orderPriceDecimals, orderRawEncodable, toRawOrderValue } from '@/lib/tokenformat';
import { parseUnits } from '@/lib/eth/units';
import { quoteSymbols } from '@/lib/markets';
import { includeNativeBig } from '@/lib/tokenSearch';
import { utcOffsetLabel } from '@/lib/timeformat';
import { CopyIcon, ExpandIcon, CloseIcon } from '@/components/Icons';
import TradingChart, { DEFAULT_INDICATORS, type ChartIndicators } from '@/components/TradingChart';
import WalletUnlock from '@/components/WalletUnlock';
import { useTransactionConfirm } from '@/components/TransactionConfirm';
import {
  PriceChart, VolumeChart, INTERVALS,
  type ChartData, type ChartPoint,
} from '@/components/MarketChart';
import { MONO_FONT } from '@/constants/fonts';
import type { MarketPrice, OrderInfo, RecentTrade, TokenItem, WalletAccountItem } from '@/types/api';

const PERCENTS = [25, 50, 75, 100] as const;

/**
 * Quote assets the screen can price a token against: the chain base "bc"
 * plus the fixed tokens that exist on the L1 order chain. Issuer-backed
 * symbols are resolved by their canonical token id (lib/issuerQuote), the rest
 * by name. Binance-style pair labels keep the traded token on the left and the
 * quote on the right, e.g. BTC/CNY.
 */
const QUOTE_SYMBOLS = quoteSymbols();

/** Indicator toggles shown in the chart's indicators dialog. */
const INDICATOR_OPTS: { key: keyof ChartIndicators; label: string }[] = [
  { key: 'ma', label: 'trade.indMA' },
  { key: 'boll', label: 'trade.indBOLL' },
  { key: 'vol', label: 'trade.indVOL' },
  { key: 'macd', label: 'trade.indMACD' },
  { key: 'rsi', label: 'trade.indRSI' },
  { key: 'kdj', label: 'trade.indKDJ' },
];

interface SelectedToken {
  tokenid: string;
  tokenname: string;
  decimals: number;
}

type QuoteToken = SelectedToken;

const BC_QUOTE: QuoteToken = {
  tokenid: 'bc',
  tokenname: 'BC',
  decimals: BC_DECIMALS,
};

/** Native BIG is tradable on L1, but it has no `searchExchangeTokens` row. */
const BIG_TOKEN: MarketPrice = {
  tokenid: 'bc',
  tokenname: 'BIG',
  price: '0',
  change: '0',
  executedquantity: '0',
  decimals: BC_DECIMALS,
};

interface BookLevel {
  price: number;
  amount: number;
  total: number;
}

type OrderKind = 'buy' | 'sell';

/**
 * Binance-style spot trade screen, laid out like the reference trade page:
 *
 *   ┌── pair + 24h stats ──────────────────────────────────────────┐
 *   │ Order Book │      Chart (top)                              │ Market      │
 *   │  (asks)    │ ──────────────────────────────                │ Trades      │
 *   │  (bids)    │      Buy form     │     Sell form             │ (recent)    │
 *   └────────────┴────────────────────┴───────────────────────────┴─────────────┘
 *
 * On narrow screens the columns stack and the two order forms collapse into a
 * Buy/Sell toggle (Binance's mobile behaviour).
 *
 * Live data comes from the L1 order chain: the aggregated bid/ask book from
 * `getOrders`, executed matches from `getOrdersTicker`, and the time-series
 * from `getOrdersTicker`. Raw prices are scaled by the **quote** token's
 * decimals plus the quote shift (Java formats the ticker price with
 * `base.getDecimals() + getOrderPriceShift(base)`); quantities use the traded
 * token's decimals.
 */
export default function TradeScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  // Deep link from the Predict tab: `/trade?chain=prediction&tokenid=<outcome>
  // &quote=<collateral>&tokenname=<label>` opens this market's order book
  // instead of an empty generic Spot page.
  const params = useLocalSearchParams<{ chain?: string; tokenid?: string; tokenname?: string; quote?: string }>();
  const { theme } = useUnistyles();
  const { isUnlocked, publicInfo, getUnlockedWallet } = useWallet();
  const confirmImportant = useTransactionConfirm();
  const { width, height } = useWindowDimensions();
  const isWide = width >= 820;

  const [tokenSearch, setTokenSearch] = React.useState('');
  const [tokenResults, setTokenResults] = React.useState<MarketPrice[]>([]);
  const [searching, setSearching] = React.useState(false);
  const [selected, setSelected] = React.useState<SelectedToken | null>(null);
  const tokenDecimals = selected ? decimalsFor(selected.tokenid, selected.decimals) : 0;

  const [interval, setIntervalMinutes] = React.useState(1440);
  const [intervalOpen, setIntervalOpen] = React.useState(false);
  const [chart, setChart] = React.useState<ChartData | null>(null);
  const [chartW, setChartW] = React.useState(320);
  // Chart presentation: a close-price line (default, Binance's line type) or
  // OHLC candles; and a full-screen mode that expands the pane.
  const [chartMode, setChartMode] = React.useState<'line' | 'candles'>('line');
  const [chartFull, setChartFull] = React.useState(false);
  // Prefer the TradingView (lightweight-charts) pane; fall back to the built-in
  // SVG chart if the library cannot initialise.
  const [chartLib, setChartLib] = React.useState(true);
  const [indicators, setIndicators] = React.useState<ChartIndicators>(DEFAULT_INDICATORS);
  const [indOpen, setIndOpen] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  const [orders, setOrders] = React.useState<OrderInfo[]>([]);
  const [trades, setTrades] = React.useState<RecentTrade[]>([]);
  const [stats, setStats] = React.useState<{ last: number; change: number; high: number; low: number; vol: number }>({ last: 0, change: 0, high: 0, low: 0, vol: 0 });

  // Shared price (Binance syncs the price across the buy/sell forms) with a
  // separate amount/total per side; mobile shows one side at a time.
  const [price, setPrice] = React.useState('');
  const [amountBuy, setAmountBuy] = React.useState('');
  const [totalBuy, setTotalBuy] = React.useState('');
  const [amountSell, setAmountSell] = React.useState('');
  const [totalSell, setTotalSell] = React.useState('');
  const [mobileSide, setMobileSide] = React.useState<OrderKind>('buy');
  const [submitting, setSubmitting] = React.useState<OrderKind | null>(null);

  const [balances, setBalances] = React.useState<WalletAccountItem[]>([]);
  const [quote, setQuote] = React.useState<QuoteToken>(BC_QUOTE);
  const [quotes, setQuotes] = React.useState<QuoteToken[]>([BC_QUOTE]);
  /**
   * True once the quote list resolved. The default-market effect must wait for
   * it: running with the BC-only placeholder would pick a different pair and
   * then re-select (overwriting whatever the user tapped) when the real list
   * arrives, and it would fire the chart/market requests twice.
   */
  const [quotesReady, setQuotesReady] = React.useState(false);

  // Raw order prices are scaled by the **quote** token's decimals plus the
  // quote shift (Wallet.java:1868-1872). The traded token's decimals scale only
  // the quantity (and the settlement divisor).
  const priceDecimals = orderPriceDecimals(quote.decimals, quote.tokenid);

  /** Raw long → human number using the token's decimals. */
  // Raw order values arrive as decimal strings (BigInteger); parse them
  // exactly before scaling for display.
  const toHuman = (raw: string | number | bigint | null | undefined, dec: number) =>
    Number(toRawOrderValue(raw)) / Math.pow(10, dec);
  const trim = (v: number) => (Number.isFinite(v) ? String(Number(v.toFixed(8))) : '');

  const searchTokens = async (keyword: string) => {
    setTokenSearch(keyword);
    if (!keyword.trim()) { setTokenResults([]); return; }
    setSearching(true);
    try {
      const res = await httpService.searchExchangeTokens(keyword.trim());
      if (res.success && res.data) {
        const rows: MarketPrice[] = res.data.map((tk) => ({
          tokenid: tk.tokenid,
          tokenname: tk.tokenname || tk.tokenid?.slice(0, 8),
          price: '0', change: '0', executedquantity: '0', decimals: tk.decimals,
        }));
        // BIG is the native chain token (id "bc") and has no token-index row.
        setTokenResults(includeNativeBig(rows, keyword, BIG_TOKEN));
      }
    } catch (e) { console.error('Error searching tokens:', e); }
    finally { setSearching(false); }
  };

  // Resolve the known quote assets (BC plus the issuer-backed stablecoins).
  // A symbol the issuer publishes is resolved by its canonical L1 token id, so
  // a token that merely shares the name cannot become the market's quote.
  const loadQuotes = React.useCallback(async (): Promise<QuoteToken[]> => {
    const found = await discoverIssuerQuotes({
      symbols: QUOTE_SYMBOLS,
      loadIssuerAssets: getIssuerAssets,
      findById: (tokenid) => httpService.findExchangeTokenById(tokenid),
      findByName: (symbol) => httpService.findExchangeToken(symbol),
    });
    const quotes: QuoteToken[] = [BC_QUOTE];
    for (const entry of found) {
      if (entry.tokenid === BC_QUOTE.tokenid) continue;
      if (quotes.some((q) => q.tokenid === entry.tokenid)) continue;
      quotes.push({
        tokenid: entry.tokenid,
        tokenname: entry.tokenname,
        decimals: entry.decimals ?? 0,
      });
    }
    return quotes;
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      let found: QuoteToken[] = [BC_QUOTE];
      try {
        found = await loadQuotes();
      } catch {
        /* keep the BC quote; token search still works */
      } finally {
        // Even a failed discovery must release the default-market effect.
        if (!cancelled) {
          setQuotes(found);
          setQuotesReady(true);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [loadQuotes]);

  const selectQuote = (next: QuoteToken) => {
    if (next.tokenid === quote.tokenid) return;
    // A pair cannot quote a token against itself (e.g. BIG/BC is invalid).
    if (selected && next.tokenid === selected.tokenid) return;
    setQuote(next);
    if (selected) {
      loadChart(selected, interval, next);
      loadMarket(selected, next);
    }
  };

  const selectToken = (tk: { tokenid: string; tokenname?: string; decimals?: number }, q: QuoteToken = quote) => {
    const next: SelectedToken = {
      tokenid: tk.tokenid,
      tokenname: tk.tokenname || tk.tokenid.slice(0, 8),
      decimals: decimalsFor(tk.tokenid, tk.decimals),
    };
    // Selecting BIG while BC is the quote would be BIG/BC; move to the first
    // available non-BIG quote instead (normally USDT).
    const nextQuote = next.tokenid === q.tokenid
      ? (quotes.find((x) => x.tokenid !== next.tokenid) ?? q)
      : q;
    // Compare with the CURRENT quote state, not with the requested `q`.
    // Deep links pass a quote that is not selected yet (Home BTC/CNY while the
    // default market is still Nvidia/USDT); comparing against `q` left the
    // header on USDT even though the data was loaded for CNY.
    if (nextQuote.tokenid !== quote.tokenid) setQuote(nextQuote);
    setSelected(next);
    setTokenSearch(next.tokenname);
    setTokenResults([]);
    loadChart(next, interval, nextQuote);
    loadMarket(next, nextQuote);
  };

  // Apply the Predict deep link once (and after the quote list resolves, so a
  // non-BC collateral is picked up rather than falling back to BIG). Resolve
  // the traded token's decimals before selecting it: a deep link used to leave
  // non-BC tokens at 0 decimals, mis-sizing the quantity.
  const presetRef = React.useRef(false);
  React.useEffect(() => {
    const tokenid = typeof params.tokenid === 'string' ? params.tokenid : '';
    if (!tokenid || presetRef.current) return undefined;
    const tokenname = typeof params.tokenname === 'string' ? params.tokenname : undefined;
    const wantedQuote = typeof params.quote === 'string' ? params.quote : '';
    if (typeof params.chain === 'string' && params.chain) {
      if (httpService.getActiveL1ChainId() !== params.chain) httpService.setActiveL1ChainId(params.chain);
    }
    let cancelled = false;
    void (async () => {
      let decimals: number | undefined;
      try {
        const listed = tokenname ? await httpService.findExchangeToken(tokenname) : undefined;
        const fallback = listed ?? (await httpService.searchExchangeTokens(tokenid)).data
          ?.find((tk) => tk.tokenid === tokenid);
        decimals = fallback?.decimals;
      } catch {
        /* keep undefined; decimalsFor falls back to the token convention */
      }
      if (cancelled) return;
      if (wantedQuote && wantedQuote !== BC_QUOTE.tokenid) {
        const q = quotes.find((x) => x.tokenid === wantedQuote);
        if (!q) return; // quote list still loading
        presetRef.current = true;
        selectToken({ tokenid, tokenname, decimals }, q);
        return;
      }
      presetRef.current = true;
      selectToken({ tokenid, tokenname, decimals }, BC_QUOTE);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.tokenid, params.tokenname, params.quote, params.chain, quotes]);

  const loadChart = async (token: SelectedToken, intervalMinutes: number, q: QuoteToken = quote) => {
    try {
      const res = await httpService.getOrdersTickerSeries(token.tokenid, intervalMinutes, q.tokenid);
      if (res.success && res.data) {
        const resp = res.data as { tickers?: any[]; tokennames?: Record<string, TokenItem> };
        const dec = decimalsFor(token.tokenid, resp.tokennames?.[token.tokenid]?.decimals ?? token.decimals);
        const pdec = orderPriceDecimals(q.decimals, q.tokenid);
        const datas: ChartPoint[] = (resp.tickers || [])
          .filter((tk: any) => tk.tokenid === token.tokenid)
          .map((tk: any) => ({
            price: toHuman(tk.price, pdec),
            executedQuantity: toHuman(tk.executedQuantity, dec),
            time: Number(tk.inserttime) * 1000,
          }))
          .filter((d) => d.time > 0);
        setChart({ tokenid: token.tokenid, tokenname: token.tokenname, datas });
      }
    } catch (e) { console.error('Error loading chart:', e); }
  };

  const loadMarket = async (token: SelectedToken, q: QuoteToken = quote) => {
    setLoading(true);
    try {
      const [bookRes, tradesRes, dayRes] = await Promise.all([
        httpService.getOrderBook(token.tokenid),
        httpService.getRecentTrades(token.tokenid, q.tokenid),
        httpService.getOrdersTickerSeries(token.tokenid, 1440, q.tokenid),
      ]);

      if (bookRes.success && bookRes.data) {
        // Keep only orders whose traded leg is this token against the quote.
        setOrders(bookRes.data.orders.filter((o) =>
          (o.offerTokenid === token.tokenid || o.targetTokenid === token.tokenid) &&
          (o.offerTokenid === q.tokenid || o.targetTokenid === q.tokenid)));
      }

      if (tradesRes.success && tradesRes.data) {
        setTrades((tradesRes.data.tickers || []).filter((tk) => tk.tokenid === token.tokenid));
      }

      if (dayRes.success && dayRes.data) {
        const resp = dayRes.data as { tickers?: any[]; tokennames?: Record<string, TokenItem> };
        const dec = decimalsFor(token.tokenid, resp.tokennames?.[token.tokenid]?.decimals ?? token.decimals);
        const pdec = orderPriceDecimals(q.decimals, q.tokenid);
        const pts = (resp.tickers || [])
          .filter((tk: any) => tk.tokenid === token.tokenid)
          .map((tk: any) => ({
            price: toHuman(tk.price, pdec),
            qty: toHuman(tk.executedQuantity, dec),
            time: Number(tk.inserttime) * 1000,
          }))
          .sort((a, b) => a.time - b.time);
        if (pts.length > 0) {
          const first = pts[0].price;
          const last = pts[pts.length - 1].price;
          setStats({
            last,
            change: first > 0 ? ((last - first) / first) * 100 : 0,
            high: Math.max(...pts.map((p) => p.price)),
            low: Math.min(...pts.map((p) => p.price)),
            vol: pts.reduce((s, p) => s + p.qty, 0),
          });
          setPrice((cur) => (cur && Number(cur) > 0 ? cur : String(last)));
        }
      }
    } catch (e) { console.error('Error loading market:', e); }
    finally { setLoading(false); setRefreshing(false); }
  };

  /** Balances on the active L1 order chain (Avbl for the two order forms). */
  const loadBalances = React.useCallback(async () => {
    if (!isUnlocked || !publicInfo?.address) return;
    const unlocked = getUnlockedWallet();
    if (!unlocked) return;
    try {
      const l1Url = httpService.getL1Url();
      const l1Base = httpService.l1Bases(l1Url)[0] ?? l1Url;
      // An order is signed by the primary Bigt-Ai key and can only spend that
      // key's UTXOs. Summing every key's balance (as the payment screen does)
      // showed a dual-key wallet funds it could not actually place an order
      // with, so availability must come from the signing key alone.
      const res = await httpService.getBalancesOn(
        l1Base,
        unlocked.wallet.privateKey,
        unlocked.wallet.keyType,
      );
      if (res.success && res.data) setBalances(res.data);
    } catch (e) { console.error('Error loading L1 balances:', e); }
  }, [isUnlocked, publicInfo?.address, getUnlockedWallet]);

  // Preselect the default market on first open: Nvidia quoted in USDT when the
  // chain has it (the new prod order market), then CNY, then BC. A deep link
  // from Home / Predict owns the selection instead.
  React.useEffect(() => {
    if (typeof params.tokenid === 'string' && params.tokenid) return undefined;
    // The quote list must be resolved before a pair is chosen (see
    // `quotesReady`); the effect then runs exactly once for the real list.
    if (!quotesReady) return undefined;
    let cancelled = false;
    (async () => {
      try {
        // Same resolver as the quote list: issuer-backed symbols are bound to
        // the canonical token id, never to a same-named one.
        const available = quotes;
        if (cancelled) return;
        const defaultQuote = available.find((q) => q.tokenid !== BC_QUOTE.tokenid) ?? BC_QUOTE;
        const findToken = async (name: string, firstIfNoExact = false) => {
          const res = await httpService.searchExchangeTokens(name);
          if (!res.success || !res.data || res.data.length === 0) return undefined;
          const want = name.trim().toUpperCase();
          return res.data.find((tk) => (tk.tokenname || '').trim().toUpperCase() === want)
            ?? (firstIfNoExact ? res.data[0] : undefined);
        };
        const token = (await findToken('Nvidia')) ?? (await findToken('yuan', true));
        if (cancelled || !token) return;
        if (defaultQuote.tokenid !== BC_QUOTE.tokenid) setQuote(defaultQuote);
        selectToken({ tokenid: token.tokenid, tokenname: token.tokenname, decimals: token.decimals }, defaultQuote);
      } catch { /* no default market available */ }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.tokenid, quotesReady, quotes]);

  React.useEffect(() => { loadBalances(); }, [loadBalances]);

  const onRefresh = () => {
    if (!selected) return;
    setRefreshing(true);
    loadChart(selected, interval);
    loadMarket(selected);
    loadBalances();
  };

  const changeInterval = (minutes: number) => {
    setIntervalMinutes(minutes);
    if (selected) loadChart(selected, minutes);
  };

  const balOf = (tokenid: string) =>
    Number(balances.find((b) => b.tokenid === tokenid)?.balance || 0);
  const availableFor = (kind: OrderKind) =>
    kind === 'buy' ? balOf(quote.tokenid) : selected ? balOf(selected.tokenid) : 0;

  const amountOf = (kind: OrderKind) => (kind === 'buy' ? amountBuy : amountSell);
  const setAmountOf = (kind: OrderKind, v: string) => (kind === 'buy' ? setAmountBuy(v) : setAmountSell(v));
  const setTotalOf = (kind: OrderKind, v: string) => (kind === 'buy' ? setTotalBuy(v) : setTotalSell(v));

  const recalc = (kind: OrderKind) => {
    const p = parseFloat(price) || 0;
    const a = parseFloat(amountOf(kind)) || 0;
    setTotalOf(kind, p * a > 0 ? trim(p * a) : '');
  };

  const applyPercent = (kind: OrderKind, pct: number) => {
    const p = parseFloat(price) || 0;
    const avbl = availableFor(kind);
    if (kind === 'sell') {
      const a = (avbl * pct) / 100;
      setAmountSell(trim(a));
      setTotalSell(p * a > 0 ? trim(p * a) : '');
    } else {
      if (p <= 0) return;
      const a = ((avbl * pct) / 100) / p;
      setAmountBuy(trim(a));
      setTotalBuy(trim(p * a));
    }
  };

  const submitOrder = async (kind: OrderKind) => {
    if (!selected || !publicInfo?.address) return;
    const priceNum = parseFloat(price);
    const amountNum = parseFloat(amountOf(kind));
    if (!priceNum || priceNum <= 0) { Alert.alert('', t('trade.invalidPrice')); return; }
    if (!amountNum || amountNum <= 0) { Alert.alert('', t('trade.invalidAmount')); return; }
    if (!isUnlocked) { Alert.alert(t('wallet.locked'), t('order.unlockFirst')); return; }

    const wallet = getUnlockedWallet();
    if (!wallet) { Alert.alert('', t('order.unlockFirst')); return; }
    const l1Url = httpService.getL1Url();
    if (!l1Url) { Alert.alert('', t('order.noL1')); return; }

    // Important transaction: OS device unlock (Android) / wallet password (web).
    const sideLabel = kind === 'buy' ? t('order.buy') : t('order.sell');
    const approved = await confirmImportant({
      subtitle: t('order.placeOrder', { side: sideLabel }),
      // Full pair and quote-denominated price: a bare number is ambiguous
      // between the base and quote token.
      reason: `${sideLabel} ${amountOf(kind)} ${selected.tokenname} @ ${price} ${quote.tokenname}`
        + ` (${selected.tokenname}/${quote.tokenname})`,
    });
    if (!approved) { Alert.alert(t('transaction.error'), t('confirm.cancelled')); return; }

    // Exact integers: the raw price uses the QUOTE token's decimals, the raw
    // quantity the traded token's decimals. Do not round through a float.
    let priceRaw: bigint;
    let amountRaw: bigint;
    try {
      priceRaw = parseUnits(price, priceDecimals);
      amountRaw = parseUnits(amountOf(kind), tokenDecimals);
    } catch {
      Alert.alert('', t('trade.invalidAmount'));
      return;
    }
    if (priceRaw <= 0n || amountRaw <= 0n) {
      Alert.alert('', t('trade.invalidAmount'));
      return;
    }
    if (!orderRawEncodable(priceRaw, amountRaw, tokenDecimals, quote.tokenid)) {
      Alert.alert('', t('trade.priceTooLarge'));
      return;
    }

    setSubmitting(kind);
    try {
      const dec = tokenDecimals;
      const txHash = await orderOnLayer1({
        side: kind,
        privateKeyHex: wallet.wallet.privateKey,
        keyType: wallet.wallet.keyType,
        l1Url: httpService.l1Bases(l1Url)[0] ?? l1Url,
        tokenId: selected.tokenid,
        price: priceRaw,
        amount: amountRaw,
        baseToken: quote.tokenid,
        decimals: dec,
      });
      recordOrder({
        side: kind,
        tokenId: selected.tokenid,
        tokenName: selected.tokenname,
        baseToken: quote.tokenid,
        price,
        amount: amountOf(kind),
        decimals: dec,
        fromAddress: publicInfo.address,
        txHash,
      });
      Alert.alert(
        t('trade.orderPlaced'),
        t('order.orderPlacedDesc', { side: kind === 'buy' ? t('order.buy') : t('order.sell'), amount: amountNum, token: selected.tokenname, price: priceNum }),
      );
      setAmountOf(kind, '');
      setTotalOf(kind, '');
      loadMarket(selected);
      loadBalances();
    } catch (e: any) {
      Alert.alert('', e.message || t('trade.submitFailed'));
    } finally { setSubmitting(null); }
  };

  const book = React.useMemo(() => {
    const askMap = new Map<number, number>();
    const bidMap = new Map<number, number>();
    for (const o of orders) {
      const rawPrice = toRawOrderValue(o.price);
      if (rawPrice <= 0n) continue;
      const s = (o.side || '').toUpperCase();
      const isBuy = s === 'BUY' || (s !== 'SELL' && o.offerTokenid === (o.orderBaseToken || quote.tokenid));
      const levelPrice = toHuman(rawPrice, priceDecimals);
      const amountRaw = isBuy ? o.targetValue : o.offerValue;
      const levelAmount = toHuman(amountRaw, tokenDecimals);
      const map = isBuy ? bidMap : askMap;
      map.set(levelPrice, (map.get(levelPrice) || 0) + levelAmount);
    }
    const build = (map: Map<number, number>, desc: boolean): BookLevel[] => {
      const levels = [...map.entries()].map(([p, a]) => ({ price: p, amount: a, total: 0 }));
      levels.sort((a, b) => (desc ? b.price - a.price : a.price - b.price));
      let cum = 0;
      for (const l of levels) { cum += l.amount; l.total = cum; }
      return levels.slice(0, 12);
    };
    // Binance layout: both sides descend top→bottom and the best price sits
    // nearest the last-price row in the middle — asks are built best-first
    // (for the cheapest-12 slice + totals) then reversed for display.
    let askVol = 0;
    for (const v of askMap.values()) askVol += v;
    let bidVol = 0;
    for (const v of bidMap.values()) bidVol += v;
    return { asks: build(askMap, false).reverse(), bids: build(bidMap, true), askVol, bidVol };
  }, [orders, tokenDecimals, priceDecimals, quote.tokenid]);

  const myOrders = React.useMemo(
    () => (publicInfo?.address
      ? orders.filter((o) => (o.beneficiaryAddress || '').toLowerCase() === publicInfo.address.toLowerCase())
      : []),
    [orders, publicInfo?.address],
  );

  const recentTrades = React.useMemo(
    () => [...trades]
      .sort((a, b) => Number(b.inserttime) - Number(a.inserttime))
      .slice(0, 30)
      .map((tr, i, arr) => {
        const prev = arr[i + 1];
        return {
          price: toHuman(tr.price, priceDecimals),
          amount: toHuman(tr.executedQuantity, tokenDecimals),
          time: Number(tr.inserttime) * 1000,
          up: !prev || toRawOrderValue(tr.price) >= toRawOrderValue(prev.price),
        };
      }),
    [trades, tokenDecimals, priceDecimals],
  );

  const fmtNum = (v: number, maxFrac = 6) =>
    Number.isFinite(v) ? v.toLocaleString(undefined, { maximumFractionDigits: maxFrac }) : '0';
  // A bare clock time is ambiguous across days, so the AM/PM suffix is
  // replaced by the date: "HH:mm:ss MM/DD" (24-hour).
  const fmtTime = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  };
  const maxTotal = Math.max(book.asks[book.asks.length - 1]?.total ?? 0, book.bids[book.bids.length - 1]?.total ?? 0, 1);
  // Binance's buy/sell pressure split under the book.
  const bookDepth = book.askVol + book.bidVol;
  const bidPct = bookDepth > 0 ? (book.bidVol / bookDepth) * 100 : 50;
  const askPct = 100 - bidPct;
  const intervalLabel = INTERVALS.find((iv) => iv.minutes === interval)?.label ?? '1d';
  // Times are rendered in the device timezone; label it next to the selector.
  const tzLabel = utcOffsetLabel(Date.now());
  const sortedTimes = chart?.datas?.length ? [...chart.datas].sort((a, b) => a.time - b.time) : [];
  const firstTime = sortedTimes[0]?.time ?? 0;
  const lastTime = sortedTimes[sortedTimes.length - 1]?.time ?? 0;
  const changeColor = stats.change >= 0 ? theme.colors.positive : theme.colors.negative;

  const statItems = (
    <>
      <View style={s.statItem}>
        <Text style={s.statLabel}>{t('trade.lastPrice')}</Text>
        <Text style={[s.statValue, { color: changeColor }]} testID="trade-last-price">{fmtNum(stats.last)}</Text>
      </View>
      <View style={s.statItem}>
        <Text style={s.statLabel}>{t('trade.change24h')}</Text>
        <Text style={[s.statValue, { color: changeColor }]} testID="trade-change">{`${stats.change >= 0 ? '+' : ''}${stats.change.toFixed(2)}%`}</Text>
      </View>
      <View style={s.statItem}>
        <Text style={s.statLabel}>{t('trade.high24h')}</Text>
        <Text style={s.statValue}>{fmtNum(stats.high)}</Text>
      </View>
      <View style={s.statItem}>
        <Text style={s.statLabel}>{t('trade.low24h')}</Text>
        <Text style={s.statValue}>{fmtNum(stats.low)}</Text>
      </View>
      <View style={s.statItem}>
        <Text style={s.statLabel}>{t('trade.vol24h')}</Text>
        <Text style={s.statValue}>{fmtNum(stats.vol, 2)}</Text>
      </View>
    </>
  );

  const pairHeader = (
    <View style={s.card}>
      <View style={s.headerRow}>
        <View style={s.pairPicker}>
          <TextInput
            style={s.input}
            value={tokenSearch}
            onChangeText={searchTokens}
            placeholder={t('trade.searchToken')}
            placeholderTextColor={theme.colors.text.secondary}
            autoCapitalize="none" autoCorrect={false}
            testID="trade-token-search"
          />
          {searching ? (
            <ActivityIndicator size="small" color={theme.colors.primary} style={{ marginTop: 8 }} />
          ) : tokenResults.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, marginTop: 8 }} testID="trade-token-results">
              {tokenResults.map((tk, i) => (
                <TouchableOpacity key={i} style={[s.chip, selected?.tokenid === tk.tokenid && s.chipActive]} onPress={() => selectToken(tk)} testID={`trade-token-${i}`}>
                  <Text style={[s.chipText, selected?.tokenid === tk.tokenid && s.chipTextActive]}>{tk.tokenname}</Text>
                  <Text style={[s.chipSub, selected?.tokenid === tk.tokenid && s.chipSubActive]}>{tk.tokenid.slice(0, 10)}...</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          ) : selected ? (
            <View style={s.selectedRow}>
              <Text style={s.selectedText} testID="trade-selected-token" numberOfLines={1}>
                {selected.tokenname} / {quote.tokenname}
              </Text>
              <TouchableOpacity
                style={s.copyBtn}
                accessibilityRole="button"
                accessibilityLabel={t('receive.copy')}
                testID="trade-token-copy"
                onPress={() => { Clipboard.setStringAsync(selected.tokenid).catch(() => {}); }}
              >
                <CopyIcon size={14} color={theme.colors.text.link} />
              </TouchableOpacity>
            </View>
          ) : null}
          {quotes.length > 1 && (
            <View style={s.quoteRow} testID="trade-quote-options">
              {quotes.map((q) => (
                <TouchableOpacity
                  key={q.tokenid}
                  style={[s.chip, quote.tokenid === q.tokenid && s.chipActive]}
                  onPress={() => selectQuote(q)}
                  testID={`trade-quote-${q.tokenname.toLowerCase()}`}
                >
                  <Text style={[s.chipText, quote.tokenid === q.tokenid && s.chipTextActive]}>
                    {q.tokenname.toUpperCase()}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </View>
        {isWide && <View style={s.statsInline}>{statItems}</View>}
      </View>
      {!isWide && <View style={s.statsRow}>{statItems}</View>}
    </View>
  );

  const orderBookCard = (
    <View style={s.card} testID="trade-orderbook">
      <Text style={s.cardTitle}>{t('trade.orderBook')}</Text>
      <View style={s.bookHead}>
        <Text style={[s.bookHeadText, s.bookPrice]}>{t('trade.price')}({quote.tokenname})</Text>
        <Text style={[s.bookHeadText, s.bookAmount]}>{t('order.amount')}</Text>
        <Text style={[s.bookHeadText, s.bookTotal]}>{t('order.total')}</Text>
      </View>
      {!selected ? (
        <View style={s.emptyCard}><Text style={s.emptyText}>{t('trade.selectFirst')}</Text></View>
      ) : orders.length === 0 ? (
        <View style={s.emptyCard}><Text style={s.emptyText}>{t('trade.noOrders')}</Text></View>
      ) : (
        <>
          <Text style={[s.bookSide, { color: theme.colors.negative }]} testID="trade-asks-label">{t('order.sell')}</Text>
          <View testID="trade-asks">
            {book.asks.map((l) => (
              <View key={`a-${l.price}`} style={s.bookRow}>
                <View style={[s.depthBar, { width: (`${Math.max((l.total / maxTotal) * 100, 2)}%` as `${number}%`), backgroundColor: theme.colors.accent.red }]} />
                <Text style={[s.bookPrice, { color: theme.colors.negative }]}>{fmtNum(l.price)}</Text>
                <Text style={[s.bookAmount, s.mono]}>{fmtNum(l.amount)}</Text>
                <Text style={[s.bookTotal, s.mono]}>{fmtNum(l.total)}</Text>
              </View>
            ))}
          </View>
          <View style={s.midPrice}>
            <Text style={[s.midPriceText, { color: changeColor }]}>{fmtNum(stats.last)}</Text>
          </View>
          <Text style={[s.bookSide, { color: theme.colors.positive }]} testID="trade-bids-label">{t('order.buy')}</Text>
          <View testID="trade-bids">
            {book.bids.map((l) => (
              <View key={`b-${l.price}`} style={s.bookRow}>
                <View style={[s.depthBar, { width: (`${Math.max((l.total / maxTotal) * 100, 2)}%` as `${number}%`), backgroundColor: theme.colors.accent.emerald }]} />
                <Text style={[s.bookPrice, { color: theme.colors.positive }]}>{fmtNum(l.price)}</Text>
                <Text style={[s.bookAmount, s.mono]}>{fmtNum(l.amount)}</Text>
                <Text style={[s.bookTotal, s.mono]}>{fmtNum(l.total)}</Text>
              </View>
            ))}
          </View>
          <View style={s.bookRatio} testID="trade-book-ratio">
            <Text style={[s.bookRatioLabel, { color: theme.colors.positive }]}>{`B ${bidPct.toFixed(2)}%`}</Text>
            <View style={s.bookRatioBar}>
              <View style={[s.bookRatioSeg, { width: (`${bidPct}%` as `${number}%`), backgroundColor: theme.colors.positive }]} />
              <View style={[s.bookRatioSeg, { width: (`${askPct}%` as `${number}%`), backgroundColor: theme.colors.negative }]} />
            </View>
            <Text style={[s.bookRatioLabel, { color: theme.colors.negative }]}>{`${askPct.toFixed(2)}% S`}</Text>
          </View>
        </>
      )}
    </View>
  );

  const recentTradesCard = (
    <View style={s.card} testID="trade-recent-trades">
      <Text style={s.cardTitle}>{t('trade.recentTrades')}</Text>
      <View style={s.bookHead}>
        <Text style={[s.bookHeadText, s.bookPrice]}>{t('trade.price')}({quote.tokenname})</Text>
        <Text style={[s.bookHeadText, s.bookAmount]}>{t('order.amount')}</Text>
        <Text style={[s.bookHeadText, s.bookTotal]}>{t('trade.time')} ({tzLabel})</Text>
      </View>
      {recentTrades.length === 0 ? (
        <View style={s.emptyCard}><Text style={s.emptyText}>{t('trade.noTrades')}</Text></View>
      ) : (
        recentTrades.map((tr, i) => (
          <View key={i} style={s.bookRow} testID={`trade-trade-${i}`}>
            <Text style={[s.bookPrice, { color: tr.up ? theme.colors.positive : theme.colors.negative }]}>{fmtNum(tr.price)}</Text>
            <Text style={[s.bookAmount, s.mono]}>{fmtNum(tr.amount)}</Text>
            <Text style={[s.bookTotal, s.mono]}>{fmtTime(tr.time)}</Text>
          </View>
        ))
      )}
    </View>
  );

  const myOrdersCard = myOrders.length > 0 ? (
    <View style={s.card} testID="trade-my-orders">
      <Text style={s.cardTitle}>{t('order.yourOrders')}</Text>
      <View style={s.bookRow}>
        <Text style={[s.bookHeadText, s.bookPrice]} />
        <Text style={[s.bookHeadText, s.bookAmount]}>{t('order.amount')}</Text>
        <Text style={[s.bookHeadText, s.bookTotal]}>{t('order.total')}</Text>
      </View>
      {myOrders.map((o, i) => {
        const isBuy = (o.side || '').toUpperCase() === 'BUY';
        const amount = toHuman(isBuy ? o.targetValue : o.offerValue, tokenDecimals);
        const price = toHuman(o.price, priceDecimals);
        // Total notional of the order: price × amount, in the quote token.
        const total = Number(price) * Number(amount);
        return (
          <View key={i} style={s.bookRow} testID={`trade-my-order-${i}`}>
            <Text style={[s.bookPrice, { color: isBuy ? theme.colors.positive : theme.colors.negative }]}>
              {isBuy ? t('order.buy') : t('order.sell')}
            </Text>
            <Text style={[s.bookAmount, s.mono]}>{fmtNum(amount)} @ {fmtNum(price)}</Text>
            <Text style={[s.bookTotal, s.mono]} testID={`trade-my-order-${i}-total`}>
              {fmtNum(total)} {quote.tokenname.toUpperCase()}
            </Text>
          </View>
        );
      })}
    </View>
  ) : null;

  const chartColors = {
    up: theme.colors.positive,
    down: theme.colors.negative,
    line: theme.colors.accent.blue,
    text: theme.colors.text.secondary,
    grid: theme.colors.divider,
    background: 'transparent',
  };

  const chartCard = (
    <View style={s.card} onLayout={(e) => setChartW(Math.max(e.nativeEvent.layout.width - 28, 160))}>
      <View style={s.chartHeader}>
        <Text style={s.cardTitle}>{selected ? `${selected.tokenname} / ${quote.tokenname}` : t('trade.title')}</Text>
        <View style={s.chartControls}>
          {loading && <ActivityIndicator size="small" color={theme.colors.primary} />}
          <View style={s.modeToggle} testID="trade-chart-mode">
            <TouchableOpacity
              onPress={() => setChartMode('line')}
              style={[s.modeBtn, chartMode === 'line' && s.modeBtnActive]}
              testID="trade-chart-mode-line"
              accessibilityRole="button"
              accessibilityState={{ selected: chartMode === 'line' }}
            >
              <Text style={[s.modeBtnText, chartMode === 'line' && s.modeBtnTextActive]}>{t('trade.line')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setChartMode('candles')}
              style={[s.modeBtn, chartMode === 'candles' && s.modeBtnActive]}
              testID="trade-chart-mode-candles"
              accessibilityRole="button"
              accessibilityState={{ selected: chartMode === 'candles' }}
            >
              <Text style={[s.modeBtnText, chartMode === 'candles' && s.modeBtnTextActive]}>{t('trade.candles')}</Text>
            </TouchableOpacity>
          </View>
          {chartLib && (
            <TouchableOpacity
              onPress={() => setIndOpen(true)}
              style={s.indicatorBtn}
              testID="trade-chart-indicators"
              accessibilityRole="button"
              accessibilityLabel={t('trade.indicators')}
            >
              <Text style={s.indicatorBtnText}>{t('trade.indicators')}</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            onPress={() => setChartFull(true)}
            style={s.expandBtn}
            testID="trade-chart-expand"
            accessibilityRole="button"
            accessibilityLabel={t('trade.fullscreen')}
          >
            <ExpandIcon size={16} color={theme.colors.text.secondary} />
          </TouchableOpacity>
        </View>
      </View>
      {selected && (
        <View style={s.intervalRow} testID="trade-intervals">
          <TouchableOpacity
            onPress={() => setIntervalOpen(true)}
            style={s.intervalSelect}
            testID="trade-interval-select"
            accessibilityRole="button"
            accessibilityLabel={intervalLabel}
          >
            <Text style={s.intervalSelectText}>{intervalLabel}</Text>
            <Text style={s.intervalCaret}>▾</Text>
          </TouchableOpacity>
          <Text style={s.tzText}>{tzLabel}</Text>
        </View>
      )}
      <Modal visible={intervalOpen} transparent animationType="fade" onRequestClose={() => setIntervalOpen(false)}>
        <TouchableOpacity style={s.modalOverlay} activeOpacity={1} onPress={() => setIntervalOpen(false)}>
          <View style={s.intervalDialog}>
            <ScrollView style={s.intervalList} showsVerticalScrollIndicator={false}>
              {INTERVALS.map((iv) => (
                <TouchableOpacity
                  key={iv.minutes}
                  onPress={() => { setIntervalOpen(false); changeInterval(iv.minutes); }}
                  style={[s.intervalOption, interval === iv.minutes && s.intervalOptionActive]}
                  testID={`trade-interval-${iv.minutes}`}
                >
                  <Text style={[s.intervalOptionText, interval === iv.minutes && s.intervalOptionTextActive]}>{iv.label}</Text>
                  {interval === iv.minutes && <Text style={s.intervalOptionCheck}>✓</Text>}
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        </TouchableOpacity>
      </Modal>
      {!selected ? (
        <View style={s.emptyCard}><Text style={s.emptyText}>{t('trade.selectFirst')}</Text></View>
      ) : chart && chart.datas.length === 0 ? (
        <View style={s.emptyCard}><Text style={s.emptyText}>{t('chart.noData')}</Text></View>
      ) : chartLib ? (
        <TradingChart
          chart={chart}
          mode={chartMode}
          intervalMinutes={interval}
          height={isWide ? 300 : 340}
          colors={chartColors}
          indicators={indicators}
          testID="trade-chart-pro"
          onError={() => setChartLib(false)}
        />
      ) : (
        <>
          <PriceChart
            chart={chart}
            width={chartW}
            height={isWide ? 200 : 220}
            intervalMinutes={interval}
            mode={chartMode}
            lineColor={theme.colors.accent.blue}
            dividerColor={theme.colors.divider}
            textColor={theme.colors.text.secondary}
            posColor={theme.colors.positive}
            negColor={theme.colors.negative}
            testID="trade-chart-price"
          />
          <View style={s.dateRow}>
            <Text style={s.dateLabel}>{firstTime ? new Date(firstTime).toLocaleDateString() : ''}</Text>
            <Text style={s.dateLabel}>{intervalLabel}</Text>
            <Text style={s.dateLabel}>{lastTime ? new Date(lastTime).toLocaleDateString() : ''}</Text>
          </View>
          <VolumeChart
            chart={chart}
            width={chartW}
            height={isWide ? 90 : 110}
            intervalMinutes={interval}
            textColor={theme.colors.text.secondary}
            posColor={theme.colors.positive}
            negColor={theme.colors.negative}
            testID="trade-chart-volume"
          />
        </>
      )}
    </View>
  );

  const orderPanel = (kind: OrderKind) => {
    const isBuy = kind === 'buy';
    const amount = isBuy ? amountBuy : amountSell;
    const total = isBuy ? totalBuy : totalSell;
    const avbl = availableFor(kind);
    const unit = isBuy ? quote.tokenname : selected?.tokenname ?? '';
    const accent = isBuy ? theme.colors.accent.emerald : theme.colors.accent.red;
    return (
      <View style={[s.card, s.orderPanel]} testID={`trade-${kind}-panel`}>
        <View style={s.panelHead}>
          <Text style={[s.panelTitle, { color: isBuy ? theme.colors.positive : theme.colors.negative }]}>
            {isBuy ? t('order.buy') : t('order.sell')}
          </Text>
          <Text style={s.panelSub}>{baseTokenLabel()}</Text>
        </View>
        <View style={s.avblRow}>
          <Text style={s.avblLabel}>{t('transaction.available')}</Text>
          <Text style={s.avblValue}>{fmtNum(avbl)} {unit}</Text>
        </View>
        <View style={s.fieldGroup}>
          <Text style={s.fieldLabel}>{t('trade.priceLabel', { token: quote.tokenname })}</Text>
          <TextInput
            style={s.input} value={price}
            onChangeText={(v) => {
              setPrice(v);
              const p = parseFloat(v) || 0;
              const ab = parseFloat(amountBuy) || 0;
              const as = parseFloat(amountSell) || 0;
              setTotalBuy(p * ab > 0 ? trim(p * ab) : '');
              setTotalSell(p * as > 0 ? trim(p * as) : '');
            }}
            keyboardType="decimal-pad" placeholder="0.00"
            placeholderTextColor={theme.colors.text.secondary}
            testID={`trade-${kind}-price`}
          />
        </View>
        <View style={s.fieldGroup}>
          <Text style={s.fieldLabel}>{t('order.amount')}</Text>
          <TextInput
            style={s.input} value={amount}
            onChangeText={(v) => { setAmountOf(kind, v); const p = parseFloat(price) || 0; const a = parseFloat(v) || 0; setTotalOf(kind, p * a > 0 ? trim(p * a) : ''); }}
            keyboardType="decimal-pad" placeholder="0.00"
            placeholderTextColor={theme.colors.text.secondary}
            testID={`trade-${kind}-amount`}
          />
        </View>
        <View style={s.percentRow}>
          {PERCENTS.map((pct) => (
            <TouchableOpacity key={pct} style={s.percentBtn} onPress={() => applyPercent(kind, pct)} testID={`trade-${kind}-${pct}`}>
              <Text style={s.percentText}>{pct}%</Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={s.totalRow}>
          <Text style={s.totalLabel}>{t('order.total')}</Text>
          <Text style={s.totalValue}>{total || '0'} {quote.tokenname.toUpperCase()}</Text>
        </View>
        <TouchableOpacity
          style={[s.submitBtn, { backgroundColor: accent }]}
          onPress={() => submitOrder(kind)} disabled={submitting !== null}
          testID={`trade-${kind}-submit`}
        >
          <Text style={s.submitBtnText}>
            {submitting === kind ? t('trade.placing') : `${isBuy ? t('order.buy') : t('order.sell')} ${selected?.tokenname ?? ''}`.trim()}
          </Text>
        </TouchableOpacity>
      </View>
    );
  };

  function baseTokenLabel() {
    return selected ? `${selected.tokenname} / ${quote.tokenname}` : quote.tokenname;
  }

  // ---- layout ---------------------------------------------------------------

  if (!isWide) {
    return (
      <View style={s.container} testID="trade-screen">
        <View style={s.pageHeader}>
          <TouchableOpacity onPress={() => router.back()} style={s.backBtn} accessibilityRole="button" accessibilityLabel={t('common.back')}>
          <Text style={s.backText}>←</Text>
        </TouchableOpacity>
        <Text style={s.pageTitle}>{t('trade.title')}</Text>
          {loading && <ActivityIndicator size="small" color={theme.colors.primary} style={{ marginLeft: 'auto' }} />}
        </View>
        <ScrollView
          style={s.scroll}
          contentContainerStyle={s.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.colors.primary} />}
        >
          {pairHeader}
          {chartCard}
          {!isUnlocked ? (
            <View style={s.card}><WalletUnlock fullScreen={false} subtitle={t('order.unlockFirst')} testID="trade-unlock" /></View>
          ) : (
            <>
              <View style={s.sideToggle}>
                <TouchableOpacity style={[s.sideBtn, mobileSide === 'buy' && s.sideBuyActive]} onPress={() => setMobileSide('buy')} testID="trade-tab-buy">
                  <Text style={[s.sideBtnText, mobileSide === 'buy' && s.sideBtnTextActive]}>{t('order.buy')}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[s.sideBtn, mobileSide === 'sell' && s.sideSellActive]} onPress={() => setMobileSide('sell')} testID="trade-tab-sell">
                  <Text style={[s.sideBtnText, mobileSide === 'sell' && s.sideBtnTextActive]}>{t('order.sell')}</Text>
                </TouchableOpacity>
              </View>
              {orderPanel(mobileSide)}
            </>
          )}
          {orderBookCard}
          {recentTradesCard}
          {myOrdersCard}
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={s.container} testID="trade-screen">
      <View style={s.pageHeader}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} accessibilityRole="button" accessibilityLabel={t('common.back')}>
          <Text style={s.backText}>←</Text>
        </TouchableOpacity>
        <Text style={s.pageTitle}>{t('trade.title')}</Text>
        {loading && <ActivityIndicator size="small" color={theme.colors.primary} style={{ marginLeft: 'auto' }} />}
      </View>
      <ScrollView
        style={s.scroll}
        contentContainerStyle={s.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.colors.primary} />}
      >
        {pairHeader}
        <View style={s.columns}>
          <View style={s.colBook}>{orderBookCard}</View>
          <View style={s.colCenter}>
            {chartCard}
            {!isUnlocked ? (
              <View style={s.card}><WalletUnlock fullScreen={false} subtitle={t('order.unlockFirst')} testID="trade-unlock" /></View>
            ) : (
              <View style={s.formsRow}>
                <View style={s.formCol}>{orderPanel('buy')}</View>
                <View style={s.formCol}>{orderPanel('sell')}</View>
              </View>
            )}
          </View>
          <View style={s.colTrades}>
            {recentTradesCard}
            {myOrdersCard}
          </View>
        </View>
      </ScrollView>

      {/* Full-screen chart: the same pane expanded to the whole viewport. */}
      <Modal visible={indOpen} transparent animationType="fade" onRequestClose={() => setIndOpen(false)}>
        <TouchableOpacity style={s.modalOverlay} activeOpacity={1} onPress={() => setIndOpen(false)}>
          <View style={s.indicatorDialog} testID="trade-indicators-dialog">
            <Text style={s.indicatorTitle}>{t('trade.indicators')}</Text>
            {INDICATOR_OPTS.map(({ key, label }) => (
              <TouchableOpacity
                key={key}
                style={s.indicatorRow}
                onPress={() => setIndicators((prev) => ({ ...prev, [key]: !prev[key] }))}
                testID={`trade-ind-${key}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: indicators[key] }}
              >
                <Text style={s.indicatorLabel}>{t(label)}</Text>
                <Text style={[s.indicatorCheck, indicators[key] && { color: theme.colors.primary }]}>
                  {indicators[key] ? '✓' : ''}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      <Modal visible={chartFull} animationType="fade" onRequestClose={() => setChartFull(false)}>
        <View style={[s.fullScreen, { backgroundColor: theme.colors.groupped.background }]} testID="trade-chart-fullscreen">
          <View style={s.fullHeader}>
            <Text style={s.fullTitle} numberOfLines={1}>
              {selected ? `${selected.tokenname} / ${quote.tokenname}` : t('trade.title')}
            </Text>
            <Text style={s.fullSub}>{intervalLabel}</Text>
            <View style={s.modeToggle}>
              <TouchableOpacity
                onPress={() => setChartMode('line')}
                style={[s.modeBtn, chartMode === 'line' && s.modeBtnActive]}
                testID="trade-chart-fullscreen-mode-line"
                accessibilityRole="button"
                accessibilityState={{ selected: chartMode === 'line' }}
              >
                <Text style={[s.modeBtnText, chartMode === 'line' && s.modeBtnTextActive]}>{t('trade.line')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => setChartMode('candles')}
                style={[s.modeBtn, chartMode === 'candles' && s.modeBtnActive]}
                testID="trade-chart-fullscreen-mode-candles"
                accessibilityRole="button"
                accessibilityState={{ selected: chartMode === 'candles' }}
              >
                <Text style={[s.modeBtnText, chartMode === 'candles' && s.modeBtnTextActive]}>{t('trade.candles')}</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity
              onPress={() => setChartFull(false)}
              style={s.fullClose}
              testID="trade-chart-fullscreen-close"
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
            >
              <CloseIcon size={20} color={theme.colors.text.primary} />
            </TouchableOpacity>
          </View>
          {chart && chart.datas.length > 0 ? (
            <View style={s.fullBody}>
              {chartLib ? (
                <TradingChart
                  chart={chart}
                  mode={chartMode}
                  intervalMinutes={interval}
                  height={Math.round(height * 0.72)}
                  colors={chartColors}
                  indicators={indicators}
                  testID="trade-chart-fullscreen-pro"
                  onError={() => setChartLib(false)}
                />
              ) : (
                <>
                  <PriceChart
                    chart={chart}
                    width={width}
                    height={Math.round(height * 0.5)}
                    intervalMinutes={interval}
                    mode={chartMode}
                    lineColor={theme.colors.accent.blue}
                    dividerColor={theme.colors.divider}
                    textColor={theme.colors.text.secondary}
                    posColor={theme.colors.positive}
                    negColor={theme.colors.negative}
                    testID="trade-chart-fullscreen-price"
                  />
                  <View style={s.dateRow}>
                    <Text style={s.dateLabel}>{firstTime ? new Date(firstTime).toLocaleDateString() : ''}</Text>
                    <Text style={s.dateLabel}>{intervalLabel}</Text>
                    <Text style={s.dateLabel}>{lastTime ? new Date(lastTime).toLocaleDateString() : ''}</Text>
                  </View>
                  <VolumeChart
                    chart={chart}
                    width={width}
                    height={Math.round(height * 0.2)}
                    intervalMinutes={interval}
                    textColor={theme.colors.text.secondary}
                    posColor={theme.colors.positive}
                    negColor={theme.colors.negative}
                    testID="trade-chart-fullscreen-volume"
                  />
                </>
              )}
            </View>
          ) : (
            <View style={s.emptyCard}><Text style={s.emptyText}>{t('chart.noData')}</Text></View>
          )}
        </View>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.groupped.background },
  pageHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 14 },
  backBtn: { padding: 4 },
  backText: { fontSize: 22, color: theme.colors.text.link, fontWeight: '700' },
  pageTitle: { fontSize: 20, fontWeight: '700', color: theme.colors.text.primary },
  scroll: { flex: 1 },
  content: { padding: 12, paddingBottom: 40 },

  card: { backgroundColor: theme.colors.groupped.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 12, marginBottom: 12 },
  cardTitle: { fontSize: 14, fontWeight: '700', color: theme.colors.text.primary, marginBottom: 6 },
  input: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.groupped.background, color: theme.colors.text.primary, padding: 9, fontSize: 14 },

  // pair header
  headerRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 16 },
  pairPicker: { flex: 1, minWidth: 0 },
  chip: { backgroundColor: theme.colors.groupped.background, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: theme.colors.border },
  chipActive: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  chipText: { fontSize: 12, fontWeight: '600', color: theme.colors.text.link },
  chipTextActive: { color: '#FFFFFF' },
  chipSub: { fontSize: 10, color: theme.colors.text.secondary, marginTop: 1 },
  chipSubActive: { color: '#FFFFFF', opacity: 0.85 },
  selectedRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  selectedText: { flexShrink: 1, fontSize: 16, fontWeight: '700', color: theme.colors.text.primary, fontFamily: MONO_FONT },
  copyBtn: { padding: 4 },
  quoteRow: { flexDirection: 'row', gap: 6, marginTop: 8 },
  statsInline: { flexDirection: 'row', flexWrap: 'wrap', gap: 14, flexShrink: 0, maxWidth: '60%' },
  statsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 14, marginTop: 12, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 },
  statItem: { minWidth: 72 },
  statLabel: { fontSize: 10, color: theme.colors.text.secondary, textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 2 },
  statValue: { fontSize: 14, fontWeight: '700', color: theme.colors.text.primary, fontFamily: MONO_FONT },

  // chart
  chartHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  chartControls: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  modeToggle: { flexDirection: 'row', borderRadius: 6, overflow: 'hidden', borderWidth: 1, borderColor: theme.colors.border },
  modeBtn: { paddingHorizontal: 8, paddingVertical: 4, backgroundColor: theme.colors.groupped.background },
  modeBtnActive: { backgroundColor: theme.colors.primary },
  modeBtnText: { fontSize: 11, fontWeight: '600', color: theme.colors.text.secondary },
  modeBtnTextActive: { color: '#FFFFFF' },
  expandBtn: { padding: 4, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.groupped.background },
  indicatorBtn: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.groupped.background },
  indicatorBtnText: { fontSize: 11, fontWeight: '600', color: theme.colors.text.secondary },
  indicatorDialog: { backgroundColor: theme.colors.groupped.surface, borderRadius: 12, padding: 16, minWidth: 220, alignSelf: 'center', marginTop: '30%' },
  indicatorTitle: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary, marginBottom: 8 },
  indicatorRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10 },
  indicatorLabel: { fontSize: 14, color: theme.colors.text.primary },
  indicatorCheck: { fontSize: 14, fontWeight: '700', color: 'transparent', width: 16, textAlign: 'center' },
  fullScreen: { flex: 1 },
  fullHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 12, paddingBottom: 8 },
  fullTitle: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary, flexShrink: 1 },
  fullSub: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary },
  fullClose: { marginLeft: 'auto', padding: 6 },
  fullBody: { flex: 1 },
  intervalRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  intervalSelect: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.groupped.background },
  intervalSelectText: { fontSize: 12, fontWeight: '700', color: theme.colors.text.primary },
  intervalCaret: { fontSize: 10, color: theme.colors.text.secondary },
  tzText: { fontSize: 10, fontWeight: '600', color: theme.colors.text.secondary },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'center', alignItems: 'center' },
  intervalDialog: { width: 200, maxWidth: '80%', borderRadius: theme.borderRadius.xl, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.groupped.surface, paddingVertical: 6 },
  intervalList: { maxHeight: 320 },
  intervalOption: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 10 },
  intervalOptionActive: { backgroundColor: theme.colors.groupped.background },
  intervalOptionText: { fontSize: 14, color: theme.colors.text.primary },
  intervalOptionTextActive: { fontWeight: '700' },
  intervalOptionCheck: { fontSize: 14, color: theme.colors.text.link },
  dateRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 2, marginBottom: 6 },
  dateLabel: { fontSize: 10, color: theme.colors.text.secondary },

  // 3-column layout
  columns: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  colBook: { width: 212, flexShrink: 0 },
  colCenter: { flex: 1, minWidth: 0 },
  colTrades: { width: 236, flexShrink: 0 },
  formsRow: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  formCol: { flex: 1, minWidth: 0 },
  orderPanel: { marginBottom: 12 },
  panelHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  panelTitle: { fontSize: 15, fontWeight: '800' },
  panelSub: { fontSize: 11, color: theme.colors.text.secondary, fontFamily: MONO_FONT },
  avblRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  avblLabel: { fontSize: 11, color: theme.colors.text.secondary },
  avblValue: { fontSize: 11, color: theme.colors.text.primary, fontFamily: MONO_FONT },
  fieldGroup: { marginBottom: 10 },
  fieldLabel: { fontSize: 11, fontWeight: '600', color: theme.colors.text.secondary, marginBottom: 5 },
  percentRow: { flexDirection: 'row', gap: 6, marginBottom: 10 },
  percentBtn: { flex: 1, alignItems: 'center', paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.groupped.background },
  percentText: { fontSize: 11, fontWeight: '600', color: theme.colors.text.secondary },
  totalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8, borderTopWidth: 1, borderTopColor: theme.colors.border, marginBottom: 10 },
  totalLabel: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary },
  totalValue: { fontSize: 14, fontWeight: '700', color: theme.colors.text.primary, fontFamily: MONO_FONT },
  submitBtn: { borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  submitBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },

  // mobile buy/sell toggle
  sideToggle: { flexDirection: 'row', borderRadius: 10, overflow: 'hidden', borderWidth: 1, borderColor: theme.colors.border, marginBottom: 12 },
  sideBtn: { flex: 1, paddingVertical: 10, alignItems: 'center' },
  sideBuyActive: { backgroundColor: theme.colors.accent.emerald },
  sideSellActive: { backgroundColor: theme.colors.accent.red },
  sideBtnText: { fontSize: 15, fontWeight: '600', color: theme.colors.text.secondary },
  sideBtnTextActive: { color: '#FFFFFF' },

  // order book / trades table
  bookHead: { flexDirection: 'row', alignItems: 'center', paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: theme.colors.border },
  bookHeadText: { fontSize: 10, color: theme.colors.text.secondary, textTransform: 'uppercase', letterSpacing: 0.3 },
  bookRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 3, position: 'relative' },
  depthBar: { position: 'absolute', right: 0, top: 1, bottom: 1, opacity: 0.12, borderRadius: 2 },
  bookPrice: { flex: 1, fontSize: 11, fontWeight: '600', fontFamily: MONO_FONT },
  bookAmount: { flex: 1, textAlign: 'right', fontSize: 11, color: theme.colors.text.primary },
  bookTotal: { flex: 1, textAlign: 'right', fontSize: 11, color: theme.colors.text.secondary },
  mono: { fontFamily: MONO_FONT },
  midPrice: { alignItems: 'center', paddingVertical: 6 },
  midPriceText: { fontSize: 16, fontWeight: '800', fontFamily: MONO_FONT },
  bookSide: { fontSize: 10, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5, paddingVertical: 3 },
  bookRatio: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  bookRatioLabel: { fontSize: 10, fontWeight: '700', fontFamily: MONO_FONT },
  bookRatioBar: { flex: 1, height: 6, borderRadius: 3, overflow: 'hidden', flexDirection: 'row', backgroundColor: theme.colors.border },
  bookRatioSeg: { height: '100%' },
  emptyCard: { alignItems: 'center', padding: 20 },
  emptyText: { fontSize: 12, color: theme.colors.text.secondary, textAlign: 'center' },
}));
