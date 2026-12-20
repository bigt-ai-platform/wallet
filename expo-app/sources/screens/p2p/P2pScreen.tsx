import * as React from 'react';
import {
  View, Text, ScrollView, ActivityIndicator, TouchableOpacity,
  TextInput, Image, Linking, AppState, Platform,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { useTranslation } from 'react-i18next';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useWallet } from '@/state/wallet';
import { signingKeys } from '@/lib/walletKeys';
import { MONO_FONT } from '@/constants/fonts';
import { P2P_ENGINE_PUBKEYS } from '@/constants/app';
import WalletUnlock from '@/components/WalletUnlock';
import { useTransactionConfirm } from '@/components/TransactionConfirm';
import { CloseIcon, HelpIcon, SearchIcon } from '@/components/Icons';
import PhoneVerifyCard from './PhoneVerifyCard';
import { p2pPdfUrl, tzRegion } from '@/lib/docs';
import { deviceVerifyDue } from '@/lib/p2pDeviceRead';
import {
  instructionsVisibility,
  localInstructionsDeadline,
  monotonicNow,
  toCachedInstructions,
  type CachedInstructions,
} from '@/lib/p2pInstructions';
import { p2pIdentityFromWallet, shortDid } from '@/lib/p2pIdentity';
import { formatDateTimeZone } from '@/lib/timeformat';
import { exceedsBalance, findBalance, amountToRaw, perUnitPrice, totalAmount, sellerEscrowDeposit } from '@/lib/p2pBalance';
import { checkP2pFill, filterP2pOrders } from '@/lib/p2pOrderBook';
import { mergeSwaps } from '@/lib/p2pSwapMerge';
import { railCurrency, railsCurrency, railLabel, toggleRailSelection } from '@/lib/p2pRails';
import { profileQrDataUrl, profileQrVerdict, railUsesQr } from '@/lib/p2pProfileQr';
import { P2P_BIG_FEE, escrowDepositFee } from 'p2p-protocol';
import { txFeeAmount, txFeeRaw } from '@/lib/txFee';
import { formatTokenAmount } from '@/lib/tokenformat';
import { BIG_TOKEN, includeNativeBig } from '@/lib/tokenSearch';
import { buildEscrowSighash, escrowVault, signEscrow, vaultEnginePubkey, vaultMatchesAddress, type EscrowHistoryOutput } from '@/lib/p2pEscrow';
import { httpService } from '@/services/http';
import { broadcastLayer0Fee, broadcastPreparedLayer0, prepareLayer0Payment } from '@/services/transaction';
import {
  clearEscrowFunding,
  escrowHistoryLookup,
  loadEscrowFunding,
  resolveEscrowFunding,
  saveEscrowFunding,
} from '@/services/p2pEscrowFunding';
import type { TokenItem, WalletAccountItem } from '@/types/api';
/** A shareable instruction-read outcome: callers decide whether to notify. */
type InstructionLoadResult = { ok: boolean; error?: string; discarded?: boolean };
import {
  cancelOrder, confirmPayment, cosignEscrow, createOrder, escrowContext, fetchInstructions, getCapabilities,
  getMyProfiles, getSwap, listOpenOrders, matchOrder, mySwaps, openDispute, p2pConfigured, presignEscrow,
  saveProfile, setSwapReceiveAddress, submitProof, transition,
  type P2pAutoReleasePolicy, type P2pCapabilities, type P2pCnyRail, type P2pIdentity, type P2pOrder,
  type P2pPaymentInstructions, type P2pPaymentProfile, type P2pSwap, type P2pSwapAction,
} from '@/services/p2p';

type Tab = 'open' | 'mine' | 'search';

/** Fiat rails (docs/p2p.md §7): buyer pays seller directly; seller confirms receipt. */
const CNY_RAILS: readonly string[] = ['wechat', 'alipay', 'bank', 'stripe'];
/** Built-in rail list — used until the engine's /capabilities report arrives. */
const DEFAULT_RAILS: readonly string[] = [...CNY_RAILS];
/** Protocol status → user-facing label (the raw constant stays in data-status). */
const STATUS_KEYS: Record<string, string> = {
  MATCHED: 'p2p.statusMatched',
  ESCROW_LOCKED: 'p2p.statusEscrowLocked',
  PAYMENT_PENDING: 'p2p.statusPaymentPending',
  PAYMENT_CLAIMED: 'p2p.statusPaymentClaimed',
  PAYMENT_VERIFIED: 'p2p.statusPaymentVerified',
  ESCROW_RELEASED: 'p2p.statusEscrowReleased',
  COMPLETED: 'p2p.statusCompleted',
  EXPIRED: 'p2p.statusExpired',
  ESCROW_REFUNDED: 'p2p.statusEscrowRefunded',
  CANCELLED: 'p2p.statusCancelled',
};
function isCnyRail(rail?: string): boolean {
  return !!rail && CNY_RAILS.includes(rail);
}

/**
 * P2P trading screen: a public sell-order book (buy) and the wallet's own
 * swaps (sell/list, lock, pay, expire/refund/cancel). All mutations are signed
 * with the wallet's PQ key; reads of own swaps are party-scoped by the engine.
 */
/** Reputation tier → language-neutral stars (docs/p2p.md §25). */
function tierStars(tier: 'new' | 'established' | 'trusted'): number {
  return tier === 'trusted' ? 3 : tier === 'established' ? 2 : 1;
}

export default function P2pScreen() {
  const { t, i18n } = useTranslation();
  const { theme } = useUnistyles();
  const { publicInfo, isUnlocked, getUnlockedWallet } = useWallet();
  const confirmImportant = useTransactionConfirm();

  const [tab, setTab] = React.useState<Tab>('open');
  const [loading, setLoading] = React.useState(true);
  const [orders, setOrders] = React.useState<P2pOrder[]>([]);
  const [swaps, setSwaps] = React.useState<P2pSwap[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [selected, setSelected] = React.useState<P2pOrder | null>(null);
  // The ad whose folder is open: ads render as collapsed folders (a summary
  // row); expanding one reveals the terms and the buy/sell panel for it.
  const [expandedOrder, setExpandedOrder] = React.useState<string | null>(null);
  // The swap whose device-side verification ("Verify with my phone") is open.
  const [verifySwap, setVerifySwap] = React.useState<P2pSwap | null>(null);
  const [buyRecv, setBuyRecv] = React.useState('');
  // Taker's fill amount (crypto) — ≤ the order's remaining; empty = take all.
  // The fiat total is kept in sync via the order's unit price (Binance lets you
  // type either).
  const [buyFill, setBuyFill] = React.useState('');
  const [buyFillFiat, setBuyFillFiat] = React.useState('');
  const [txHashes, setTxHashes] = React.useState<Record<string, string>>({});
  const [txIds, setTxIds] = React.useState<Record<string, string>>({});
  // Inline feedback: react-native-web's Alert.alert is a no-op, so every P2P
  // result (including the CNY payment instructions the buyer must read) has to
  // render in the screen itself.
  const [notice, setNotice] = React.useState<{ ok: boolean; text: string } | null>(null);
  const scrollRef = React.useRef<ScrollView>(null);
  // Inline feedback replaces Alert.alert (a no-op on react-native-web); the
  // banner clears itself so a stale success message cannot be mistaken for the
  // result of a later action. Scroll it into view: the action buttons live far
  // down the page, so a top banner was easy to miss ("nothing happened").
  React.useEffect(() => {
    if (!notice) return undefined;
    scrollRef.current?.scrollTo({ y: 0, animated: true });
    const timer = setTimeout(() => setNotice(null), 10000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [instructions, setInstructions] = React.useState<Record<string, CachedInstructions>>({});
  /** swapId → a user-initiated instruction read is in flight (button state only). */
  const [instructionLoading, setInstructionLoading] = React.useState<Record<string, boolean>>({});
  /**
   * Bumped on every suspension. Cards use it to revalidate a stale copy once
   * per suspension — including when the screen remounts after an unlock.
   */
  const [suspensionEpoch, setSuspensionEpoch] = React.useState(0);
  /**
   * Suspension generation. Every request captures it and a response whose
   * generation is stale is dropped — a fetch that began before the app was
   * suspended must never repopulate a payable panel afterwards.
   */
  const instructionLifecycle = React.useRef(0);
  /** swapId → the in-flight read (dedupes a resume, a retry and a double tap). */
  const instructionReads = React.useRef(
    new Map<string, Promise<InstructionLoadResult>>(),
  );
  /** swapId → token of the current manual load (guards its own cleanup). */
  const instructionLoadTokens = React.useRef<Record<string, object>>({});

  // BIG is the market base on wallet.bigt.ai/p2p: sellers list BIG, buyers pay
  // fiat and receive BIG. Default fiat is CNY on the WeChat rail.
  const [giveToken, setGiveToken] = React.useState('BIG');
  // The id of the token picked from the search list, when known — the balance
  // check matches on it; a free-typed name falls back to a name match. Native
  // BIG's token id is `bc` (no token-index row to select from).
  const [giveTokenId, setGiveTokenId] = React.useState<string | null>('bc');
  const [tokenResults, setTokenResults] = React.useState<TokenItem[]>([]);
  const [tokenSearching, setTokenSearching] = React.useState(false);
  // Advisory: the seller's balances on L0 and the active L1 chain, to warn when
  // a listing exceeds what the wallet holds (the chain only enforces this at
  // escrow_lock). Empty until it loads; never blocks on an unknown balance.
  const [l0Balances, setL0Balances] = React.useState<WalletAccountItem[]>([]);
  const [l1Balances, setL1Balances] = React.useState<WalletAccountItem[]>([]);
  const [giveAmount, setGiveAmount] = React.useState('');
  const [giveChain, setGiveChain] = React.useState('L0');
  // Order side: `sell` (default) or `buy` (a bid the taker fills). A buy bid
  // carries where the poster wants the tokens delivered.
  const [orderSide, setOrderSide] = React.useState<'sell' | 'buy'>('sell');
  const [buyReceive, setBuyReceive] = React.useState('');
  const [wantCurrency, setWantCurrency] = React.useState('CNY');
  const [wantAmount, setWantAmount] = React.useState('');
  // Binance-style ad fields: unit price (the Total is derived), per-order fiat
  // limit, payment window and free-text terms.
  const [wantPrice, setWantPrice] = React.useState('');
  const [minOrder, setMinOrder] = React.useState('');
  const [maxOrder, setMaxOrder] = React.useState('');
  const [timeLimit, setTimeLimit] = React.useState('15');
  const [remarks, setRemarks] = React.useState('');
  // Book side filter (Binance's Buy/Sell tabs): the Buy tab lists sell ads you
  // can take; the Sell tab lists buy ads (bids) you can fill.
  const [bookSide, setBookSide] = React.useState<'buy' | 'sell'>('buy');
  const [bookQuery, setBookQuery] = React.useState('');
  const sideOrders = filterP2pOrders(orders, bookSide, '');
  // Search tab: matching ads from both sides (the query lives in that tab).
  const searchResults = [
    ...filterP2pOrders(orders, 'buy', bookQuery),
    ...filterP2pOrders(orders, 'sell', bookQuery),
  ];
  // The Buy/Sell tabs list their own side; the Search tab lists both sides.
  const tabOrders = tab === 'search' ? searchResults : sideOrders;
  const [validHours, setValidHours] = React.useState('24');
  const [wantRail, setWantRail] = React.useState('wechat');
  // Enabled payment methods (Binance multi-rail); `wantRail` stays the primary.
  const [rails, setRails] = React.useState<string[]>(['wechat']);
  // The taker's chosen method for the selected order (defaults to the ad's first).
  const [chosenRail, setChosenRail] = React.useState('');
  // What this engine actually serves (GET /capabilities): the enabled CNY
  // rails (empty → DEFAULT_RAILS, older engine, see p2p.ts).
  const [caps, setCaps] = React.useState<P2pCapabilities | null>(null);
  const enabledRails: readonly string[] = caps ? caps.rails : DEFAULT_RAILS;

  // Advisory availability for the sell form: compare `giveAmount` against the
  // seller's balance on `giveChain` (L0 vs the active L1). Unknown balance → no
  // warning (the chain enforces it at escrow_lock, not here).
  const availOnL0 = (giveChain.trim().toUpperCase() || 'L0') === 'L0';
  const availItem = findBalance(availOnL0 ? l0Balances : l1Balances, { tokenId: giveTokenId, tokenName: giveToken });
  const availText = availItem ? `${availItem.balance} ${availItem.tokenname}` : '';
  // The seller funds the escrow with the advertised amount **plus** the BIG
  // escrow-spend fee (`escrowSpendAmount`), so the buyer receives the full
  // amount. A seller must hold the token; a buyer pays fiat (an unfunded buyer
  // is fine).
  const sellerDeposit = sellerEscrowDeposit(giveAmount, giveToken, giveTokenId, availItem?.tokenid, availItem?.tokenname);
  const overBalance = orderSide === 'sell' && exceedsBalance(sellerDeposit, availItem);
  // `wantAmount` (the TOTAL fiat, what the instructions charge) is derived from
  // the Binance-style unit **price** × the crypto amount.
  const formTotal = totalAmount(wantPrice, giveAmount);

  // seller's CNY collection profile (mine tab)
  const [profiles, setProfiles] = React.useState<P2pPaymentProfile[]>([]);
  const [profileMethod, setProfileMethod] = React.useState<P2pCnyRail>('wechat');
  const [profileName, setProfileName] = React.useState('');
  const [profileAccount, setProfileAccount] = React.useState('');
  const [profileBank, setProfileBank] = React.useState('');
  const [profileQr, setProfileQr] = React.useState('');

  const keyHex = isUnlocked ? getUnlockedWallet()?.wallet.privateKey : undefined;
  const keyType = getUnlockedWallet()?.wallet.keyType;
  // A legacy EC wallet signs P2P with an ML-DSA identity derived from the same
  // secret (see p2pIdentityFromWallet) — otherwise every action on this screen
  // was a "please unlock first" dead end on an unlocked wallet.
  const identity = React.useMemo<P2pIdentity | null>(
    () => p2pIdentityFromWallet(keyHex, keyType),
    [keyHex, keyType],
  );

  /**
   * Wallet lifecycle. A request or state row from one wallet must never apply
   * to another: the ref is the authoritative identity for every guard, and a
   * switch to a **different** wallet clears wallet-scoped state and invalidates
   * in-flight work. A lock/unlock of the same wallet keeps the scoped state so
   * the stale copy on the cards can be revalidated on return.
   */
  const walletDidRef = React.useRef<string | null>(null);
  /**
   * Last wallet that was actually unlocked. A lock sets `identity` to null but
   * must not make the app forget which wallet owned the cached swaps: the same
   * wallet then unlocks again (keep the stale copy for revalidation), whereas a
   * different wallet must clear it. Resetting this on lock would miss the
   * A → locked → B sequence and leave A's payable QR on B's screen.
   */
  const lastWalletDid = React.useRef<string | null>(null);
  /** Bumped on every wallet switch so a profile read for the old one is dropped. */
  const profileLoad = React.useRef({ generation: 0 });
  React.useEffect(() => {
    const did = identity?.did ?? null;
    walletDidRef.current = did;
    // Locked: keep the scoped state and the last non-null identity. The next
    // unlock decides whether this is the same wallet or a switch.
    if (!did) return;
    const switched =
      !!lastWalletDid.current && lastWalletDid.current !== did;
    lastWalletDid.current = did;
    if (!switched) return;
    swapsLoad.current.generation += 1;
    instructionLifecycle.current += 1;
    instructionReads.current.clear();
    instructionLoadTokens.current = {};
    profileLoad.current.generation += 1;
    setSwaps([]);
    setInstructions({});
    setInstructionLoading({});
    // Collection details are wallet-scoped: a form left over from A must never
    // be saved as B's WeChat/Alipay account.
    setProfiles([]);
    setProfileName('');
    setProfileAccount('');
    setProfileBank('');
    setProfileQr('');
  }, [identity?.did]);

  const loadOrders = React.useCallback(async () => {
    setOrders(await listOpenOrders());
  }, []);

  /**
   * The swap list is safety state (status, dispute, arbitration outcome), so a
   * late response must not move a swap backwards: only the newest load may
   * replace membership/order, and a still-successful superseded load may only
   * advance content (higher `seq` wins).
   */
  const swapsLoad = React.useRef({ generation: 0 });
  const loadSwaps = React.useCallback(async () => {
    if (!identity) {
      setSwaps([]);
      return;
    }
    const did = identity.did;
    // A stale caller captured before a wallet switch must not even request.
    if (walletDidRef.current && walletDidRef.current !== did) return;
    const generation = ++swapsLoad.current.generation;
    const list = await mySwaps(identity);
    if (walletDidRef.current && walletDidRef.current !== did) return;
    const newest = swapsLoad.current.generation === generation;
    setSwaps((prev) =>
      mergeSwaps(prev, list, { replaceMembership: newest }),
    );
  }, [identity]);

  // Advisory balances for the sell form (L0 + the active L1 chain, matching the
  // `giveChain` field). Best-effort: a failure leaves the lists empty and the
  // check simply never fires.
  const loadBalances = React.useCallback(async () => {
    const unlocked = getUnlockedWallet();
    if (!isUnlocked || !unlocked) { setL0Balances([]); setL1Balances([]); return; }
    const keys = signingKeys(unlocked);
    const l1Url = httpService.getL1Url();
    const l1Base = httpService.l1Bases(l1Url)[0] ?? l1Url;
    const [l0, l1] = await Promise.all([
      httpService.getBalancesForKeys(keys).catch(() => null),
      httpService.getBalancesForKeysOn(l1Base, keys).catch(() => null),
    ]);
    setL0Balances(l0?.success && l0.data ? l0.data : []);
    setL1Balances(l1?.success && l1.data ? l1.data : []);
  }, [isUnlocked, getUnlockedWallet]);

  React.useEffect(() => { loadBalances(); }, [loadBalances]);

  const refresh = React.useCallback(async () => {
    if (!p2pConfigured()) { setLoading(false); return; }
    setLoading(true);
    try {
      if (tab === 'open' || tab === 'search') await loadOrders();
      else await loadSwaps();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setLoading(false);
    }
    // Advisory balances (may be slow — no L0/L1, or slow discovery): refresh
    // them off the critical path so the order/swap list is never blocked.
    void loadBalances();
  }, [tab, loadOrders, loadSwaps, loadBalances]);

  React.useEffect(() => { refresh(); }, [refresh]);

  // Keep My swaps live: the counterparty's actions (paid, confirmed, released)
  // must appear without tapping Refresh. Silent (no spinner) every 15 s and on
  // returning to the app, so a "buyer says they paid" state is visible quickly.
  const refreshSilently = React.useCallback(async () => {
    if (!p2pConfigured() || !identity) return;
    try { await loadSwaps(); } catch { /* keep the last list on a transient failure */ }
  }, [identity, loadSwaps]);

  React.useEffect(() => {
    if (!identity || !p2pConfigured() || tab !== 'mine') return undefined;
    const timer = setInterval(() => { void refreshSilently(); }, 15000);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshSilently();
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [identity, tab, refreshSilently]);

  // A suspended app can lose elapsed time (a monotonic clock may stall) and its
  // wall clock may be corrected; no cached payment deadline survives that
  // untouched. Mark every cached destination stale so the panel hides the
  // account/QR, clear the in-flight reads (a new life starts fresh) and let
  // each pending card revalidate on resume.
  React.useEffect(() => {
    if (!identity || !p2pConfigured()) return undefined;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') return;
      instructionLifecycle.current += 1;
      setSuspensionEpoch(instructionLifecycle.current);
      instructionReads.current.clear();
      // A read invalidated by the suspension must not keep its button state
      // until it settles: the buyer needs Retry immediately on return.
      instructionLoadTokens.current = {};
      setInstructionLoading({});
      setInstructions((m) => {
        let changed = false;
        const next: Record<string, CachedInstructions> = {};
        for (const [swapId, ins] of Object.entries(m)) {
          next[swapId] = ins.stale ? ins : { ...ins, stale: true };
          if (next[swapId] !== ins) changed = true;
        }
        return changed ? next : m;
      });
    });
    return () => sub.remove();
  }, [identity]);

  // Capability report (public, unsigned) once at mount. getCapabilities()
  // resolves null rather than throwing, so an older engine without
  // /capabilities keeps the screen exactly as before.
  React.useEffect(() => {
    let alive = true;
    getCapabilities().then((c) => {
      if (alive) setCaps(c);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Collection methods are per-rail: an engine with SETTLEMENT_FIAT_RAILS set
  // must not offer a method it would reject (profile chips + default pick).
  const enabledProfileMethods = React.useMemo<P2pCnyRail[]>(
    () => (CNY_RAILS as readonly P2pCnyRail[]).filter((m) => enabledRails.includes(m)),
    [enabledRails],
  );
  React.useEffect(() => {
    if (caps && caps.rails.length > 0) {
      if (!caps.rails.includes(wantRail)) {
        const primary = caps.rails[0];
        setWantRail(primary);
        // A Stripe-only engine must not default the ad to a CNY price.
        setWantCurrency(railsCurrency(caps.rails));
      }
      setRails((cur) => {
        const filtered = cur.filter((r) => caps.rails.includes(r));
        return filtered.length ? filtered : [caps.rails[0]];
      });
    }
    if (caps && enabledProfileMethods.length > 0 && !enabledProfileMethods.includes(profileMethod)) {
      setProfileMethod(enabledProfileMethods[0]);
    }
  }, [caps, wantRail, profileMethod, enabledProfileMethods]);

  const loadProfiles = React.useCallback(async () => {
    if (!identity) { setProfiles([]); return; }
    const did = identity.did;
    // A stale caller captured before a wallet switch must not even request.
    if (walletDidRef.current && walletDidRef.current !== did) return;
    const generation = ++profileLoad.current.generation;
    try {
      const list = await getMyProfiles(identity);
      // A late response for wallet A must never fill wallet B's collection form.
      if (profileLoad.current.generation !== generation) return;
      if (walletDidRef.current && walletDidRef.current !== did) return;
      if (lastWalletDid.current && lastWalletDid.current !== did) return;
      setProfiles(list);
    } catch {
      if (profileLoad.current.generation !== generation) return;
      if (walletDidRef.current && walletDidRef.current !== did) return;
      setProfiles([]);
    }
  }, [identity]);

  React.useEffect(() => {
    // Profiles gate buying/selling through a payment channel (the collection
    // details a counterparty sees only for a matched trade), so they must be
    // known before the Buy/Sell forms are usable — not only on My swaps.
    if (identity && p2pConfigured()) loadProfiles();
  }, [identity, loadProfiles]);

  // The profile form is shared by every rail: switching must show that rail's
  // own saved account, or clear it — never carry WeChat's details into a
  // WeChat→Alipay/Bank/Stripe save (each profile is stored per method).
  React.useEffect(() => {
    const saved = profiles.find((p) => p.method === profileMethod);
    setProfileName(saved?.accountName ?? '');
    setProfileAccount(saved?.account ?? '');
    setProfileBank(saved?.bankName ?? '');
    setProfileQr(saved?.qr ?? '');
  }, [profileMethod, profiles]);

  const pickRail = (rail: string) => {
    const next = toggleRailSelection(rails, rail);
    const primary = next[0] ?? rail;
    setRails(next);
    setWantRail(primary);
    setWantCurrency(railsCurrency(next));
  };

  const requireIdentity = (): P2pIdentity | null => {
    if (!isUnlocked || !publicInfo?.address) { setNotice({ ok: false, text: t('p2p.unlockFirst') }); return null; }
    if (!identity) { setNotice({ ok: false, text: t('p2p.identityUnavailable') }); return null; }
    return identity;
  };

  /** The saved collection profile for a payment rail, if the user added one. */
  const channelFor = (rail?: string | null): P2pPaymentProfile | undefined =>
    profiles.find((profile) => profile.method === rail);

  /**
   * A trade through a fiat channel needs the user's channel details (e.g. the
   * WeChat account) up front. They are stored party-scoped on the engine and
   * revealed only to the counterparty of a matched trade, never in the public
   * book — so "private, shared on demand" is enforced here: without a profile
   * for the rail the order/take cannot proceed, and the form sends the user to
   * the profile editor.
   */
  const requireChannel = (rail: string | undefined | null): boolean => {
    if (channelFor(rail)) return true;
    setNotice({ ok: false, text: t('p2p.channelRequired') });
    setProfileMethod((rail as P2pCnyRail) ?? enabledProfileMethods[0] ?? 'wechat');
    setTab('mine');
    return false;
  };

  const searchTokens = async (keyword: string) => {
    setGiveToken(keyword);
    setGiveTokenId(null);
    if (!keyword.trim()) { setTokenResults([]); return; }
    setTokenSearching(true);
    try {
      const res = await httpService.searchExchangeTokens(keyword.trim());
      const rows = res.success && res.data ? res.data : [];
      // Same rule as /trade: native BIG has no token-index row, so add it here.
      setTokenResults(includeNativeBig(rows, keyword, BIG_TOKEN));
    } catch (e) {
      console.error('Error searching tokens:', e);
      setTokenResults([]);
    } finally {
      setTokenSearching(false);
    }
  };

  const pickToken = (tk: TokenItem) => {
    setGiveToken(tk.tokenname || tk.tokenid.slice(0, 8));
    setGiveTokenId(tk.tokenid);
    setTokenResults([]);
  };

  const submitOrder = async () => {
    const id = requireIdentity();
    if (!id) return;
    const hours = parseFloat(validHours);
    if (!giveToken.trim() || !giveAmount.trim() || !wantPrice.trim() || !formTotal || !hours || hours <= 0) {
      setNotice({ ok: false, text: t('p2p.createFailed') });
      return;
    }
    // A buy bid must say where the tokens go; default to this wallet.
    const isBuy = orderSide === 'buy';
    const recv = buyReceive.trim() || publicInfo?.address || '';
    if (isBuy && !recv) {
      setNotice({ ok: false, text: t('p2p.buyFailed') });
      return;
    }
    // Advisory: don't list more than the wallet holds on `giveChain` (the chain
    // would only reject it later, at escrow_lock). Non-blocking when unknown.
    if (overBalance) {
      setNotice({ ok: false, text: t('p2p.overBalance', { amount: availText }) });
      return;
    }
    // Fiat channel (e.g. WeChat): a sell ad must have collection details for
    // EVERY rail it advertises (the engine enforces the same rule). A buy bid's
    // poster pays fiat, so the taker-seller's profile is checked at match.
    if (orderSide === 'sell') {
      const missingRail = rails.find((rail) => isCnyRail(rail) && !channelFor(rail));
      if (missingRail && !requireChannel(missingRail)) return;
    }
    // Important transaction (signs with the wallet key): device unlock first.
    const approved = await confirmImportant({
      subtitle: t('p2p.createTitle'),
      reason: `${giveAmount} ${giveToken} → ${wantAmount} ${wantCurrency}`,
    });
    if (!approved) { setNotice({ ok: false, text: t('confirm.cancelled') }); return; }
    setBusy(true);
    try {
      await createOrder(id, {
        type: isBuy ? 'limit_buy' : 'limit_sell',
        giveToken: giveToken.trim(),
        giveAmount: giveAmount.trim(),
        giveChain: giveChain.trim() || 'L0',
        wantCurrency: wantCurrency.trim() || railCurrency(rails[0] ?? 'wechat'),
        wantAmount: formTotal ?? '',
        wantRail: rails[0] ?? 'wechat',
        wantRails: rails,
        validUntil: Math.floor(Date.now() / 1000) + Math.floor(hours * 3600),
        ...(isBuy ? { receiveAddress: recv } : {}),
        ...(minOrder.trim() ? { minOrder: minOrder.trim() } : {}),
        ...(maxOrder.trim() ? { maxOrder: maxOrder.trim() } : {}),
        ...(Number(timeLimit) > 0 ? { timeLimit: Math.floor(Number(timeLimit)) } : {}),
        ...(remarks.trim() ? { remarks: remarks.trim() } : {}),
        // pin the order to the escrow key we will settle against (§26)
        ...((caps?.escrowPubkey || P2P_ENGINE_PUBKEYS[0])
          ? { enginePubkey: caps?.escrowPubkey || P2P_ENGINE_PUBKEYS[0] }
          : {}),
      });
      setGiveToken('USDT'); setGiveAmount(''); setWantAmount(''); setWantPrice('');
      setMinOrder(''); setMaxOrder(''); setRemarks('');
      setGiveTokenId(null);
      setNotice({ ok: true, text: t('p2p.created') });
      // A listed order is not a swap. Show the book side where it actually
      // appears: a sell ad is a Buy-tab listing; a buy bid is a Sell-tab
      // listing (takers sell to it). Jumping to "My swaps" made a successful
      // listing look empty.
      setTab('open');
      setBookSide(isBuy ? 'sell' : 'buy');
      setBookQuery('');
      setSelected(null);
      await loadOrders();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.createFailed') });
    } finally {
      setBusy(false);
    }
  };

  const fillError = (check: ReturnType<typeof checkP2pFill>, order: P2pOrder) =>
    check.ok ? '' : t(`p2pFill.${check.reason}`, { limit: check.limit, token: order.giveToken, currency: order.wantCurrency });

  const submitBuy = async (order: P2pOrder) => {
    const fill = checkP2pFill(order, buyFill);
    if (!fill.ok) { setNotice({ ok: false, text: fillError(fill, order) }); return; }
    const id = requireIdentity();
    if (!id) return;
    const cny = isCnyRail(order.wantRail);
    const isBid = order.type === 'limit_buy';
    // On a buy bid the taker is the seller, so it is the one that must have
    // collection details. Taking a sell ad makes this wallet the buyer — it
    // pays fiat and needs no profile (the poster's is checked engine-side).
    if (cny && isBid && !requireChannel(chosenRail || order.wantRail)) return;
    // A `limit_buy` bid is filled by a seller: no receive address is asked (the
    // poster's is used). A `limit_sell` is taken by a buyer, who gives theirs —
    // default to this wallet's address when the user left it blank.
    const receiveAddress = (buyRecv.trim() || (publicInfo?.address ?? '')).trim();
    if (!cny || (!isBid && !receiveAddress)) {
      setNotice({ ok: false, text: t('transaction.errRecipient') });
      return;
    }
    // Important transaction (signs with the wallet key): device unlock first.
    const summary = t('p2pFill.preview', { amount: fill.fill, token: order.giveToken, fiat: fill.fiat, currency: order.wantCurrency });
    const approved = await confirmImportant({
      subtitle: `${isBid ? t('order.sell') : t('p2p.buy')}: ${summary}`,
      reason: summary,
    });
    if (!approved) { setNotice({ ok: false, text: t('confirm.cancelled') }); return; }
    setBusy(true);
    try {
      const res = await matchOrder(id, order.orderId, {
        receiveAddress: isBid ? '' : receiveAddress,
        fillAmount: fill.fill,
        ...(chosenRail ? { rail: chosenRail } : {}),
      });
      setSelected(null); setBuyRecv(''); setBuyFill(''); setBuyFillFiat(''); setChosenRail('');
      setNotice({ ok: true, text: `${t('p2p.buyTitle')}: ${res.swapId}` });
      setTab('mine');
      await loadSwaps();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.buyFailed') });
    } finally {
      setBusy(false);
    }
  };

  const submitCancel = async (order: P2pOrder) => {
    const id = requireIdentity();
    if (!id) return;
    setBusy(true);
    try {
      await cancelOrder(id, order.orderId);
      setSelected(null);
      setNotice({ ok: true, text: t('p2p.cancelled') });
      await loadOrders();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.cancelOrderFailed') });
    } finally {
      setBusy(false);
    }
  };

  const runTransition = async (swap: P2pSwap, action: P2pSwapAction, extra: Record<string, unknown> = {}) => {
    const id = requireIdentity();
    if (!id) return;
    setBusy(true);
    try {
      await transition(id, swap.swapId, action, extra);
      await loadSwaps();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  /**
   * Read this swap's instructions and cache them with a locally derived
   * deadline. Deduped per swap; a response from before a suspension is dropped;
   * the network result is shared but **notification is the caller's choice**, so
   * a silent resume read never swallows a manual Retry's error.
   */
  const loadInstructions = React.useCallback(
    (
      id: P2pIdentity,
      swapId: string,
      opts: { silent?: boolean } = {},
    ): Promise<InstructionLoadResult> => {
      const existing = instructionReads.current.get(swapId);
      if (existing) return existing;
      // A stale caller captured before a wallet switch must not even request.
      if (walletDidRef.current && walletDidRef.current !== id.did)
        return Promise.resolve({ ok: false, discarded: true });
      // Never start a read in the background: a request that spans a suspension
      // must not later satisfy the foreground revalidation.
      const appState = AppState.currentState;
      if (appState && appState !== 'active')
        return Promise.resolve({ ok: true, discarded: true });
      const generation = instructionLifecycle.current;
      /** Still the same app life, wallet and foreground when the answer arrived? */
      const current = () =>
        generation === instructionLifecycle.current &&
        (!walletDidRef.current || walletDidRef.current === id.did) &&
        (!AppState.currentState || AppState.currentState === 'active');
      const run = (async (): Promise<InstructionLoadResult> => {
        let result: InstructionLoadResult;
        try {
          // Anchor the deadline translation at the request, not the response:
          // the panel may only expire early, never late. Both a monotonic and a
          // wall anchor are kept, so a clock change cannot extend the window and
          // deep sleep (which can stall a monotonic clock) cannot keep it open.
          const requestedAtWall = Date.now();
          const requestedAtMono = monotonicNow();
          const ins = await fetchInstructions(id, swapId);
          // A suspension (or any backgrounded moment) since the request makes
          // the elapsed time unknown: drop it rather than repopulate the panel.
          if (!current()) return { ok: true, discarded: true };
          const deadline = localInstructionsDeadline({
            payBy: ins.payBy,
            serverNow: ins.serverNow,
            serverNowMs: ins.serverNowMs,
            requestedAtWall,
            requestedAtMono,
          });
          // Whitelisted copy: a response field named `deadline` is ignored, and
          // the local one is always set (undefined when the engine clock is
          // unusable → the retry state, never an untrusted device clock).
          setInstructions((m) => ({
            ...m,
            [swapId]: toCachedInstructions(ins, deadline),
          }));
          result = { ok: true };
        } catch (err) {
          // A late failure of a discarded read must not paint an error over a
          // newer retry's valid instructions.
          if (!current()) return { ok: false, discarded: true };
          result = {
            ok: false,
            error: err instanceof Error ? err.message : t('p2p.actionFailed'),
          };
        }
        // The list refresh is a separate operation: its failure must not turn a
        // successfully loaded destination into an error for the buyer.
        if (result.ok && !opts.silent) await loadSwaps().catch(() => undefined);
        return result;
      })();
      instructionReads.current.set(swapId, run);
      void run.finally(() => {
        if (instructionReads.current.get(swapId) === run)
          instructionReads.current.delete(swapId);
      });
      return run;
    },
    [loadSwaps, t],
  );

  const showInstructions = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    // Loading is tracked per swap: an instruction read must never disable the
    // signed actions (above all "I have paid", which may be the buyer's only
    // recourse just before the window closes).
    const token = {};
    instructionLoadTokens.current[swap.swapId] = token;
    setInstructionLoading((m) => ({ ...m, [swap.swapId]: true }));
    try {
      const result = await loadInstructions(id, swap.swapId);
      if (!result.ok && !result.discarded) {
        setNotice({
          ok: false,
          text: result.error ?? t('p2p.actionFailed'),
        });
      }
    } finally {
      // Only this load may clear its own flag: a read invalidated by a
      // suspension is cleared immediately, and a newer retry owns the button.
      if (instructionLoadTokens.current[swap.swapId] === token) {
        delete instructionLoadTokens.current[swap.swapId];
        setInstructionLoading((m) => {
          const next = { ...m };
          delete next[swap.swapId];
          return next;
        });
      }
    }
  };

  /** Resume revalidation: silent, deduped, and never blocks signed actions. */
  const revalidateInstructions = (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    void loadInstructions(id, swap.swapId, { silent: true });
  };

  const submitPaid = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    const txId = (txIds[swap.swapId] ?? '').trim();
    if (!txId) { setNotice({ ok: false, text: t('p2p.errTxId') }); return; }
    setBusy(true);
    try {
      await submitProof(id, swap.swapId, { txId, ...(swap.remark ? { remark: swap.remark } : {}) });
      setTxIds((m) => ({ ...m, [swap.swapId]: '' }));
      await loadSwaps();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const confirmReceived = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    setBusy(true);
    try {
      await confirmPayment(id, swap.swapId);
      await loadSwaps();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const doDispute = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    setBusy(true);
    try {
      await openDispute(id, swap.swapId);
      await loadSwaps();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  // ── Escrow settlement closure (docs/p2p.md) ───────────────────────────────
  // The wallet rebuilds the exact spend skeleton the engine will rebuild
  // (same vault, same confirmed lock output, same fee rule) and signs its
  // sighash: the seller pre-signs both paths at lock (arming the auto-settle
  // hook), then either party co-signs a live release/refund.

  const escrowSighashFor = async (swap: P2pSwap, toBase58: string) => {
    // Prefer the pinned key (docs/p2p.md §26) so settlement does not depend on
    // the engine's /capabilities report; reject a pin not in the trusted engine
    // set (docs/p2p.md §27.4 #1). Falls back to the configured engine's key.
    const pubkey = vaultEnginePubkey(swap.enginePubkey, caps?.escrowPubkey, P2P_ENGINE_PUBKEYS);
    if (!pubkey) throw new Error('escrow key rejected (not a trusted enginePubkey) or missing');
    if (!swap.escrowAddress || !swap.escrowTxHash) throw new Error('swap has no locked escrow');
    const vault = escrowVault(swap.sellerDid, swap.buyerDid, pubkey);
    if (!vault) throw new Error('escrow vault unavailable (non-PQ party key)');
    // Guard against a substituted engine key: the vault we derive must hash to
    // the recorded escrow address, or we refuse to sign (docs/p2p.md §26.7).
    if (!vaultMatchesAddress(vault, swap.escrowAddress)) {
      throw new Error('escrow address does not match the vault key (enginePubkey mismatch)');
    }
    const res = await httpService.getOutputsHistory({ toAddress: swap.escrowAddress });
    if (!res.success || !res.data) throw new Error(res.error || 'could not read the escrow output');
    const skel = buildEscrowSighash({
      vault,
      outputs: res.data as unknown as EscrowHistoryOutput[],
      escrowAddress: swap.escrowAddress,
      escrowTxHash: swap.escrowTxHash,
      toBase58,
    });
    if (!skel) throw new Error('escrow output not found (lock unconfirmed or already spent)');
    return skel;
  };

  /** Seller: sign the release + refund skeletons over the fresh lock outpoint. */
  const presignSwap = async (id: P2pIdentity, swap: P2pSwap): Promise<void> => {
    const refundAddress = publicInfo?.address;
    if (!refundAddress) throw new Error(t('p2p.unlockFirst'));
    const ctx = await escrowContext(id, swap.swapId);
    const release = await escrowSighashFor(swap, ctx.receiveAddress);
    const refund = await escrowSighashFor(swap, refundAddress);
    await presignEscrow(id, swap.swapId, {
      releaseSig: signEscrow(id.key, release.sighash),
      refundSig: signEscrow(id.key, refund.sighash),
      refundAddress,
    });
  };

  const reload = async () => {
    try { await loadSwaps(); } catch { /* keep the last list on a refresh failure */ }
  };

  /** escrow_lock, then arm the settlement hook (presign both spend paths). */
  const lockAndPresign = async (swap: P2pSwap, txHashArg?: string): Promise<boolean> => {
    const id = requireIdentity();
    if (!id) return false;
    let lockOk = false;
    setBusy(true);
    try {
      const txHash = (txHashArg ?? txHashes[swap.swapId] ?? '').trim();
      // The app's L0 view can confirm a funding tx before the engine's node
      // does (separate reads), so a lock can fail with "transaction is PENDING,
      // expected CONFIRMED". Retry the transition briefly instead of leaving
      // the escrow funded but unlocked (which looked like "sent, nothing
      // happened" and needed a manual second tap).
      let lastLockError: unknown = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await transition(id, swap.swapId, 'escrow_lock', { txHash });
          lastLockError = null;
          break;
        } catch (e) {
          lastLockError = e;
          const message = e instanceof Error ? e.message : String(e);
          const retryable = /CONFIRMED|not found|insufficient|unreachable|expected|timeout|502|503|504/i.test(message);
          if (!retryable || attempt === 3) break;
          await new Promise((resolve) => setTimeout(resolve, 4000));
        }
      }
      if (lastLockError) throw lastLockError;
      lockOk = true;
      // Always attempt the presign: the engine rejects it when it has no chain
      // client, and an old `/capabilities` (or a failed fetch) must not leave a
      // freshly locked escrow unarmed. Retry because the app's selected L0 node
      // may not index the just-confirmed lock output on the first read.
      let presignError = '';
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const fresh = await getSwap(id, swap.swapId);
          await presignSwap(id, fresh);
          presignError = '';
          break;
        } catch (e) {
          presignError = e instanceof Error ? e.message : String(e);
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 2500));
        }
      }
      setNotice(
        presignError
          ? { ok: false, text: t('p2p.presignFailed', { reason: presignError }) }
          : { ok: true, text: t('p2p.presignOk') },
      );
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      await reload();
      setBusy(false);
    }
    return lockOk;
  };

  /** Poll a broadcast funding tx until L0 reports CONFIRMED. */
  const waitForFundingConfirmed = async (txHash: string): Promise<boolean> => {
    for (let i = 0; i < 50; i += 1) {
      const st = await httpService.getTransactionStatus(txHash).catch(() => null);
      if (!!st?.success && String(st.data?.status ?? '').toUpperCase() === 'CONFIRMED') return true;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    return false;
  };

  /** A successful history read, or an explicit "unavailable" (never "empty"). */
  const lookupEscrowFunding = async (
    address: string,
    tokenId: string,
    minRaw: bigint,
  ) => {
    try {
      const res = await httpService.getOutputsHistory({ toAddress: address });
      return escrowHistoryLookup(res, tokenId, minRaw);
    } catch (e) {
      return {
        state: 'unavailable' as const,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  };

  /**
   * One-click token leg: send the swap's amount from this wallet to the escrow
   * address, wait for L0 to confirm it, then submit escrow_lock with that hash.
   * The buyer's fiat leg stays manual (the wallet cannot move WeChat/Alipay
   * money); only the seller's on-chain funding is automatable.
   */
  const fundEscrowAndLock = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    const unlocked = getUnlockedWallet();
    if (!unlocked) { setNotice({ ok: false, text: t('p2p.unlockFirst') }); return; }
    if (!swap.escrowAddress) { setNotice({ ok: false, text: t('p2p.actionFailed') }); return; }
    if ((swap.giveChain ?? 'L0').trim().toUpperCase() !== 'L0') {
      setNotice({ ok: false, text: t('p2p.actionFailed') });
      return;
    }
    const giveAmount = swap.giveAmount ?? '';
    // A previous click may already have funded the escrow (the send succeeds
    // even if the lock step times out). Resume that broadcast — never send a
    // second payment — BEFORE requiring a current token balance: after a full
    // send the balance is (temporarily) zero while the transfer is in flight.
    const saved = loadEscrowFunding(id.did, swap.swapId);
    let already = saved?.txHash || null;
    let tokenId = saved?.tokenId || swap.giveToken || '';
    let deposit = sellerEscrowDeposit(giveAmount, swap.giveToken, tokenId);
    let depositRaw = saved?.amountRaw ? BigInt(saved.amountRaw) : null;
    let item: WalletAccountItem | null = null;
    let l0: WalletAccountItem[] = l0Balances;

    if (!already && saved) {
      // A legacy pre-broadcast record has no hash. Only a verified history read
      // may decide that it never made it on chain; unavailable = fail closed.
      const lookup = await lookupEscrowFunding(
        saved.escrowAddress, saved.tokenId, BigInt(saved.amountRaw),
      );
      const decision = resolveEscrowFunding(saved, lookup);
      if (decision.action === 'refuse') {
        setNotice({ ok: false, text: `${t('p2p.actionFailed')}: ${decision.error}` });
        return;
      }
      if (decision.action === 'resume') {
        already = decision.txHash;
        saveEscrowFunding({
          walletDid: id.did,
          swapId: swap.swapId,
          txHash: already,
          escrowAddress: saved.escrowAddress,
          tokenId: saved.tokenId,
          amountRaw: saved.amountRaw,
        });
      }
    }

    if (!already) {
      const balances = await httpService
        .getBalancesForKeys(signingKeys(unlocked))
        .catch(() => null);
      l0 = balances?.success && balances.data ? balances.data : l0Balances;
      item = findBalance(l0, { tokenId: swap.giveToken, tokenName: swap.giveToken });
      const raw = item && giveAmount ? amountToRaw(giveAmount, item.decimals) : null;
      deposit = sellerEscrowDeposit(giveAmount, swap.giveToken, item?.tokenid, item?.tokenname);
      depositRaw = item && deposit ? amountToRaw(deposit, item.decimals) : null;
      if (!item || raw === null || depositRaw === null) {
        setNotice({
          ok: false,
          text: t('p2p.overBalance', { amount: `0 ${swap.giveToken}` }),
        });
        return;
      }
      tokenId = item.tokenid;
      const lookup = await lookupEscrowFunding(swap.escrowAddress, tokenId, raw);
      const decision = resolveEscrowFunding(saved && !saved.txHash ? saved : null, lookup);
      if (decision.action === 'refuse') {
        setNotice({
          ok: false,
          text: `${t('p2p.actionFailed')}: ${decision.error}`,
        });
        return;
      }
      if (decision.action === 'resume') {
        already = decision.txHash;
        saveEscrowFunding({
          walletDid: id.did,
          swapId: swap.swapId,
          txHash: already,
          escrowAddress: swap.escrowAddress,
          tokenId,
          amountRaw: depositRaw.toString(),
        });
      }
    }

    if (already) {
      setTxHashes((m) => ({ ...m, [swap.swapId]: already! }));
      // A non-BIG funding attempt also has a separate BIG fee transaction. If
      // the principal was accepted but that fee broadcast was lost, re-submit
      // the same signed fee (same hash) while resuming the principal.
      if (saved?.feeRawTx) {
        void broadcastLayer0Fee(saved.feeRawTx).catch(() => { /* poll decides */ });
      }
    }
    const fundingFee = txFeeAmount(0);
    const isBig = tokenId.trim().toLowerCase() === 'bc';
    const totalDebit = isBig && depositRaw !== null && item
      ? `${formatTokenAmount(depositRaw + txFeeRaw(0), item.decimals)} BIG`
      : `${deposit} ${swap.giveToken} + ${fundingFee} BIG`;
    const approved = await confirmImportant({
      subtitle: t('p2p.aFundLock'),
      reason: already
        ? `${t('p2p.aLock')} ${swap.escrowAddress}\n${already}`
        // The sheet must show the full destination, the extra funding fee and
        // the total debit — not only the advertised escrow amount.
        : `${deposit} ${swap.giveToken} → ${swap.escrowAddress}\n`
          + `${t('transaction.networkFee', { fee: fundingFee, token: 'BIG' })}\n`
          + t('transaction.totalDebit', { total: totalDebit, token: '' }).trim(),
    });
    if (!approved) { setNotice({ ok: false, text: t('confirm.cancelled') }); return; }
    setBusy(true);
    try {
      let txHash = already;
      if (!txHash) {
        if (!item || depositRaw === null) {
          setNotice({ ok: false, text: t('p2p.overBalance', { amount: `0 ${swap.giveToken}` }) });
          return;
        }
        const rawOf = (it: WalletAccountItem | null): bigint | null => {
          if (!it) return null;
          try {
            return it.raw !== undefined && it.raw !== ''
              ? BigInt(it.raw)
              : amountToRaw(it.balance, it.decimals);
          } catch {
            return null;
          }
        };
        const rawBalance = rawOf(item);
        const isBig = item.tokenid.trim().toLowerCase() === 'bc';
        // The funding tx fee is 1000 raw BIG, not of the transferred token:
        // sending BIG debits `deposit + fee`; another token pays the fee in a
        // separate BIG transaction, so only the BIG balance has to cover it.
        const fundFee = txFeeRaw(0);
        const bigRaw = isBig ? rawBalance : rawOf(findBalance(l0, { tokenId: 'bc' }));
        if (rawBalance === null) {
          setNotice({
            ok: false,
            text: t('p2p.overBalance', { amount: `${item.balance} ${item.tokenname}` }),
          });
          return;
        }
        if (isBig ? depositRaw + fundFee > rawBalance : depositRaw > rawBalance) {
          setNotice({
            ok: false,
            text: t('p2p.overBalance', { amount: `${item.balance} ${item.tokenname}` }),
          });
          return;
        }
        if (!isBig && (bigRaw === null || bigRaw < fundFee)) {
          setNotice({ ok: false, text: t('transaction.insufficientFee') });
          return;
        }
        // Build and SIGN first, persist the transaction identity, and only
        // then broadcast. If the node accepts the transfer but the response (or
        // the separate BIG fee submission) is lost, the next tap resumes this
        // exact hash instead of signing and sending a second payment.
        const prepared = await prepareLayer0Payment({
          privateKeyHex: unlocked.wallet.privateKey,
          keyType: unlocked.wallet.keyType,
          keys: signingKeys(unlocked),
          toAddress: swap.escrowAddress,
          amount: depositRaw,
          tokenId: item.tokenid,
        });
        saveEscrowFunding({
          walletDid: id.did,
          swapId: swap.swapId,
          txHash: prepared.txHash,
          rawTx: prepared.rawTx,
          ...(prepared.fee ? { feeTxHash: prepared.fee.txHash, feeRawTx: prepared.fee.rawTx } : {}),
          escrowAddress: swap.escrowAddress,
          tokenId: item.tokenid,
          amountRaw: depositRaw.toString(),
        });
        setNotice({ ok: true, text: t('p2p.fundingEscrow', { amount: deposit, token: swap.giveToken }) });
        txHash = await broadcastPreparedLayer0(prepared);
        saveEscrowFunding({
          walletDid: id.did,
          swapId: swap.swapId,
          txHash,
          rawTx: prepared.rawTx,
          ...(prepared.fee ? { feeTxHash: prepared.fee.txHash, feeRawTx: prepared.fee.rawTx } : {}),
          escrowAddress: swap.escrowAddress,
          tokenId: item.tokenid,
          amountRaw: depositRaw.toString(),
        });
        setTxHashes((m) => ({ ...m, [swap.swapId]: txHash! }));
      }
      if (!txHash) { setNotice({ ok: false, text: t('p2p.actionFailed') }); return; }
      // The engine accepts only a CONFIRMED funding tx; poll L0 before locking.
      // A saved hash resumes this same poll — it never triggers a new send.
      const confirmed = await waitForFundingConfirmed(txHash);
      if (!confirmed) {
        setNotice({ ok: false, text: t('p2p.fundPending', { hash: txHash }) });
        return;
      }
      const locked = await lockAndPresign(swap, txHash);
      if (locked) clearEscrowFunding(id.did, swap.swapId);
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      await reload();
      setBusy(false);
    }
  };


  /** Buyer: repair the release address when the engine lost it (old rebuild). */
  const fixReceiveAddress = async (swap: P2pSwap, address: string) => {
    const id = requireIdentity();
    if (!id) return;
    if (!address) { setNotice({ ok: false, text: t('p2p.actionFailed') }); return; }
    setBusy(true);
    try {
      await setSwapReceiveAddress(id, swap.swapId, address);
      setNotice({ ok: true, text: t('p2p.profileSaved') });
      await reload();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const presignNow = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    setBusy(true);
    try {
      await presignSwap(id, swap);
      setNotice({ ok: true, text: t('p2p.presignOk') });
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      await reload();
      setBusy(false);
    }
  };

  /** Path A: the wallet's live signature over the release skeleton (engine adds its key). */
  const releaseEscrow = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    setBusy(true);
    try {
      const ctx = await escrowContext(id, swap.swapId);
      if (!ctx.receiveAddress) throw new Error('swap has no receive address');
      const skel = await escrowSighashFor(swap, ctx.receiveAddress);
      const res = await cosignEscrow(id, swap.swapId, { kind: 'release', sig: signEscrow(id.key, skel.sighash) });
      setNotice({ ok: true, text: res.txHash ? `${t('p2p.releaseOk')} (${res.txHash.slice(0, 12)}…)` : t('p2p.releaseOk') });
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      await reload();
      setBusy(false);
    }
  };

  /** Path A refund: the seller's signature over the refund skeleton (pays this wallet). */
  const refundEscrow = async (swap: P2pSwap) => {
    const id = requireIdentity();
    if (!id) return;
    const refundAddress = publicInfo?.address;
    if (!refundAddress) { setNotice({ ok: false, text: t('p2p.unlockFirst') }); return; }
    setBusy(true);
    try {
      const skel = await escrowSighashFor(swap, refundAddress);
      const res = await cosignEscrow(id, swap.swapId, {
        kind: 'refund', sig: signEscrow(id.key, skel.sighash), refundAddress,
      });
      setNotice({ ok: true, text: res.txHash ? `${t('p2p.refundOk')} (${res.txHash.slice(0, 12)}…)` : t('p2p.refundOk') });
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      await reload();
      setBusy(false);
    }
  };

  const saveProfileForm = async () => {
    const id = requireIdentity();
    if (!id) return;
    if (!profileName.trim() || !profileAccount.trim()) { setNotice({ ok: false, text: t('p2p.errProfile') }); return; }
    setBusy(true);
    try {
      await saveProfile(id, {
        method: profileMethod,
        accountName: profileName.trim(),
        account: profileAccount.trim(),
        ...(profileMethod === 'bank' && profileBank.trim() ? { bankName: profileBank.trim() } : {}),
        ...(profileQr ? { qr: profileQr } : {}),
      });
      setNotice({ ok: true, text: t('p2p.profileSaved') });
      await loadProfiles();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : t('p2p.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  /**
   * Pick a seller QR image (WeChat/Alipay scan-to-pay) and keep it as a data
   * URL on the profile. The engine freezes it into payment instructions when a
   * swap is locked, so the buyer can scan it from the swap card.
   */
  const pickProfileQr = async () => {
    const apply = (dataUrl: string | null) => {
      if (!dataUrl) return;
      const verdict = profileQrVerdict(dataUrl);
      if (verdict !== 'ok') {
        setNotice({
          ok: false,
          text: t(verdict === 'too-large' ? 'p2p.profileQrTooLarge' : 'p2p.actionFailed'),
        });
        return;
      }
      setProfileQr(dataUrl);
    };
    try {
      if (Platform.OS === 'web') {
        const picked = await new Promise<string | null>((resolve) => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'image/*';
          input.onchange = () => {
            const file = input.files?.[0];
            if (!file || !file.type.startsWith('image/')) { resolve(null); return; }
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(file);
          };
          input.addEventListener('cancel', () => resolve(null));
          input.click();
        });
        apply(picked);
        return;
      }
      const result = await DocumentPicker.getDocumentAsync({
        type: 'image/*',
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets?.length) return;
      const asset = result.assets[0];
      const b64 = await FileSystem.readAsStringAsync(asset.uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      apply(profileQrDataUrl(asset.mimeType, b64));
    } catch {
      setNotice({ ok: false, text: t('p2p.actionFailed') });
    }
  };

  // Help-center PDF, published to the regional docs buckets (lib/docs.ts).
  const openGuide = () => {
    const url = p2pPdfUrl(i18n.language, tzRegion());
    Linking.openURL(url).catch(() => setNotice({ ok: false, text: t('p2p.actionFailed') }));
  };
  /** Copy a full value (a PQ did is ~2.6 KB; the cards show a short form). */
  const copyValue = async (v: string) => {
    try {
      await Clipboard.setStringAsync(v);
      setNotice({ ok: true, text: t('receive.copiedAddress') });
    } catch {
      setNotice({ ok: false, text: t('p2p.actionFailed') });
    }
  };

  /**
   * Open/close an ad folder. Opening pre-fills the take panel (amount = the
   * remaining size) exactly like the old per-row Buy/Sell button did; own ads
   * only show their cancel action, never a take panel.
   */
  const toggleOrder = (o: P2pOrder) => {
    if (expandedOrder === o.orderId) {
      setExpandedOrder(null);
      setSelected(null);
      return;
    }
    setExpandedOrder(o.orderId);
    const own = !!identity && o.sellerDid === identity.did;
    if (own) {
      setSelected(null);
      return;
    }
    setSelected(o);
    // Taking a sell ad makes this wallet the buyer, so the tokens need a
    // destination. Prefill it like the create form does — leaving it blank made
    // Buy fail with a generic "Match failed" (the engine requires it).
    setBuyRecv(o.type === 'limit_sell' ? (publicInfo?.address ?? '') : '');
    setChosenRail(o.wantRails?.[0] ?? o.wantRail);
    const rem = o.remainingGive ?? o.giveAmount;
    setBuyFill(rem);
    const unit = Number(o.wantAmount) / Number(o.giveAmount);
    setBuyFillFiat(unit > 0 ? String(Number((Number(rem) * unit).toFixed(8))) : '');
  };
  // Header control: a compact "?" help symbol linking to the P2P guide PDF.
  const guideLink = (
    <TouchableOpacity
      onPress={openGuide}
      style={s.linkBtn}
      testID="p2p-guide"
      accessibilityRole="link"
      accessibilityLabel={t('p2p.guide')}
    >
      <HelpIcon size={20} color={theme.colors.primary} />
    </TouchableOpacity>
  );
  // First-run / empty state: keep the label beside the icon for discoverability.
  const guideLinkWithLabel = (
    <TouchableOpacity
      onPress={openGuide}
      style={s.guideRow}
      testID="p2p-guide"
      accessibilityRole="link"
      accessibilityLabel={t('p2p.guide')}
    >
      <HelpIcon size={20} color={theme.colors.primary} />
      <Text style={[s.refreshText, { color: theme.colors.primary }]}>{t('p2p.guide')}</Text>
    </TouchableOpacity>
  );

  if (!p2pConfigured()) {
    return (
      <View style={s.centered}>
        <Text style={s.emptyText} testID="p2p-not-configured">{t('p2p.notConfigured')}</Text>
        {guideLinkWithLabel}
      </View>
    );
  }

  // Key-protected page: every P2P action (list, take, release) is signed with
  // the wallet key, so the screen stays locked until the wallet is unlocked.
  if (!isUnlocked) {
    return <WalletUnlock subtitle={t('p2p.unlockFirst')} testID="p2p-need-unlock" />;
  }

  // Listing an ad lives on My swaps (the Buy/Sell tabs are pure books);
  // the side selector inside the form picks a sell ad or a buy bid.
  const createOrderCard = (
          <View style={s.card}>
            <Text style={s.cardTitle}>{orderSide === 'sell' ? t('p2p.createTitle') : t('p2p.buyTitle')}</Text>
            <View style={s.chips} testID="p2p-order-side">
              {(['sell', 'buy'] as const).map((side) => (
                <TouchableOpacity
                  key={side}
                  style={[s.chip, orderSide === side && { backgroundColor: theme.colors.primarySoft, borderColor: theme.colors.primary }]}
                  onPress={() => {
                    setOrderSide(side);
                    if (side === 'buy' && !buyReceive.trim()) setBuyReceive(publicInfo?.address ?? '');
                  }}
                  disabled={busy}
                  testID={`p2p-side-${side}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: orderSide === side }}
                >
                  <Text style={[s.chipText, { color: orderSide === side ? theme.colors.primary : theme.colors.text.secondary }]}>
                    {side === 'buy' ? t('order.buy') : t('order.sell')}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <View style={s.field}>
              <Text style={s.fieldLabel}>{t('p2p.giveToken')}</Text>
              <TextInput
                style={s.input}
                value={giveToken}
                onChangeText={searchTokens}
                placeholder="BIG"
                placeholderTextColor={theme.colors.text.secondary}
                autoCapitalize="none"
                autoCorrect={false}
                testID="p2p-give-token"
              />
              {tokenSearching ? (
                <ActivityIndicator size="small" color={theme.colors.primary} style={{ marginTop: 8 }} />
              ) : tokenResults.length > 0 ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, marginTop: 8 }} testID="p2p-token-results">
                  {tokenResults.map((tk, i) => (
                    <TouchableOpacity key={i} style={[s.chip, giveTokenId === tk.tokenid && s.chipActive]} onPress={() => pickToken(tk)} testID={`p2p-token-${i}`} accessibilityRole="button" accessibilityState={{ selected: giveTokenId === tk.tokenid }}>
                      <Text style={[s.chipText, giveTokenId === tk.tokenid && s.chipTextActive]}>{tk.tokenname}</Text>
                      <Text style={[s.chipSub, giveTokenId === tk.tokenid && s.chipSubActive]}>{tk.tokenid.slice(0, 10)}...</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              ) : null}
            </View>
            <Field label={t('p2p.giveAmount')} value={giveAmount} onChange={setGiveAmount} placeholder="0.00" keyboardType="decimal-pad" mono testID="p2p-give-amount" />
            {orderSide === 'sell' && (availItem || overBalance) ? (
              <Text style={[s.hint, overBalance && { color: theme.colors.accent.red }]} testID="p2p-give-available">
                {overBalance
                  ? t('p2p.overBalance', { amount: availText })
                  : t('p2p.available', { amount: availText })}
              </Text>
            ) : null}
            {orderSide === 'sell' && sellerDeposit !== giveAmount.trim() ? (
              <Text style={s.hint} testID="p2p-give-deposit">
                {t('p2p.escrowNeed', { deposit: sellerDeposit, fee: P2P_BIG_FEE, token: giveToken })}
              </Text>
            ) : null}
            <Field label={t('p2p.price')} value={wantPrice} onChange={setWantPrice} placeholder="0.00" keyboardType="decimal-pad" mono testID="p2p-want-amount" />
            {formTotal ? (
              <Text style={s.hint} testID="p2p-total">
                {t('p2p.total')}: {formTotal} {wantCurrency.trim() || 'CNY'}
              </Text>
            ) : null}
            <Field label={t('p2p.wantCurrency')} value={wantCurrency} onChange={setWantCurrency} placeholder={railCurrency(rails[0] ?? 'wechat')} testID="p2p-want-currency" />
            <Field label={t('p2p.giveChain')} value={giveChain} onChange={setGiveChain} placeholder="L0" testID="p2p-give-chain" />
            <View style={s.field}>
              <Text style={s.fieldLabel}>{t('p2p.rail')}</Text>
              <View style={s.chips}>
                {enabledRails.map((rail) => (
                  <TouchableOpacity
                    key={rail}
                    style={[s.chip, rails.includes(rail) && { backgroundColor: theme.colors.primarySoft, borderColor: theme.colors.primary }]}
                    onPress={() => pickRail(rail)}
                    disabled={busy}
                    testID={`p2p-rail-${rail}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: rails.includes(rail) }}
                  >
                    <Text style={[s.chipText, { color: rails.includes(rail) ? theme.colors.primary : theme.colors.text.secondary }]}>{railLabel(t, rail)}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
            <Field label={t('p2p.minOrder')} value={minOrder} onChange={setMinOrder} placeholder="0" keyboardType="decimal-pad" mono testID="p2p-min-order" />
            <Field label={t('p2p.maxOrder')} value={maxOrder} onChange={setMaxOrder} placeholder={formTotal ?? '0'} keyboardType="decimal-pad" mono testID="p2p-max-order" />
            <Field label={t('p2p.timeLimit')} value={timeLimit} onChange={setTimeLimit} placeholder="15" keyboardType="decimal-pad" mono testID="p2p-time-limit" />
            <Field label={t('p2p.remarks')} value={remarks} onChange={setRemarks} placeholder="" testID="p2p-remarks" />
            {orderSide === 'buy' ? (
              <Field
                label={t('p2p.receiveAddress')}
                value={buyReceive}
                onChange={setBuyReceive}
                placeholder={publicInfo?.address ?? ''}
                testID="p2p-create-recv"
              />
            ) : null}
            {isCnyRail(rails[0]) ? (
              <Text style={s.warn} testID="p2p-create-cancel-warn">
                {orderSide === 'sell' ? t('p2p.sellerCancelWarn') : t('p2p.buyerCancelWarn')}
              </Text>
            ) : null}
            <TouchableOpacity style={[s.btn, { backgroundColor: theme.colors.primary }]} onPress={submitOrder} disabled={busy || overBalance} testID="p2p-create">
              <Text style={s.btnText}>{t('p2p.create')}</Text>
            </TouchableOpacity>
          </View>
  );

  const myDid = identity?.did;

  return (
    <ScrollView ref={scrollRef} style={s.container} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <View style={s.tabs}>
        <TabButton label={t('order.buy')} active={tab === 'open' && bookSide === 'buy'} onPress={() => { setNotice(null); setTab('open'); setBookSide('buy'); setExpandedOrder(null); setSelected(null); }} testID="p2p-tab-open" />
        <TabButton label={t('order.sell')} active={tab === 'open' && bookSide === 'sell'} onPress={() => { setNotice(null); setTab('open'); setBookSide('sell'); setExpandedOrder(null); setSelected(null); }} testID="p2p-tab-sell" />
        <TabButton label={t('p2p.tabMine')} active={tab === 'mine'} onPress={() => { setNotice(null); setTab('mine'); setExpandedOrder(null); setSelected(null); }} testID="p2p-tab-mine" />
        <TabButton label={t('p2p.tabSearch')} active={tab === 'search'} onPress={() => { setNotice(null); setTab('search'); setExpandedOrder(null); setSelected(null); }} testID="p2p-tab-search" />
        <TouchableOpacity onPress={refresh} style={s.refreshBtn} testID="p2p-refresh" accessibilityRole="button">
          <Text style={[s.refreshText, { color: theme.colors.primary }]}>{t('p2p.refresh')}</Text>
        </TouchableOpacity>
        {guideLink}
      </View>

      {notice ? (
        <View
          style={[s.notice, { borderColor: notice.ok ? theme.colors.accent.emerald : theme.colors.accent.red }]}
          testID="p2p-notice"
        >
          <Text style={[s.noticeText, { color: notice.ok ? theme.colors.accent.emerald : theme.colors.accent.red }]}>
            {notice.text}
          </Text>
        </View>
      ) : null}

      {tab === 'open' || tab === 'search' ? (
        <>

          <View style={s.bookToolbar}>
            {tab === 'search' ? (
              <>
                <Text style={s.fieldLabel}>{t('p2pBook.search')}</Text>
                <View style={s.bookSearchRow}>
                  <SearchIcon size={18} color={theme.colors.text.secondary} />
                  <TextInput
                    style={[s.input, s.bookSearchInput]}
                    value={bookQuery}
                    onChangeText={(value) => { setBookQuery(value); setSelected(null); setExpandedOrder(null); }}
                    placeholder="USDT CNY WeChat"
                    placeholderTextColor={theme.colors.text.secondary}
                    accessibilityLabel={t('p2pBook.search')}
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="p2p-book-search"
                  />
                  <TouchableOpacity
                    style={s.bookClear}
                    onPress={() => { setBookQuery(''); setSelected(null); setExpandedOrder(null); }}
                    disabled={!bookQuery}
                    accessibilityRole="button"
                    accessibilityLabel={t('p2pBook.clear')}
                    accessibilityState={{ disabled: !bookQuery }}
                    testID="p2p-book-clear"
                  >
                    <CloseIcon size={18} color={bookQuery ? theme.colors.text.primary : theme.colors.text.secondary} />
                  </TouchableOpacity>
                </View>
              </>
            ) : null}
            {!loading ? (
              <Text style={s.sub} accessibilityLiveRegion="polite" testID="p2p-book-count">
                {t('p2pBook.count', { shown: tabOrders.length, total: tab === 'search' ? orders.length : tabOrders.length })}
              </Text>
            ) : null}
          </View>
          {loading ? <ActivityIndicator color={theme.colors.primary} style={s.loader} />
            : tabOrders.length === 0 ? <Text style={s.emptyText} testID="p2p-book-empty">{tab === 'search' ? t('tokens.noMatches') : bookSide === 'buy' ? t('p2p.emptyOpen') : t('p2pBook.emptyBuy')}</Text>
            : tabOrders.map((o, i) => {
              const unit = perUnitPrice(o.wantAmount, o.giveAmount);
              const fill = checkP2pFill(o, buyFill);
              const fundsBad = o.funds?.checked === true && !o.funds.sufficient;
              // Taking a sell ad needs the buyer's release address (prefilled;
              // the button is disabled if the user clears it).
              const needsRecv = o.type !== 'limit_buy' && !(buyRecv.trim() || (publicInfo?.address ?? ''));
              const fundsText = o.funds
                ? o.funds.checked
                  ? o.funds.sufficient
                    ? t('p2p.fundsVerified')
                    : t('p2p.fundsMissing')
                  : t('p2p.fundsUnverified')
                : null;
              const isExpanded = expandedOrder === o.orderId;
              const own = !!identity && o.sellerDid === identity.did;
              return (
              <View key={o.orderId} style={s.card} testID={`p2p-order-${i}`}>
                {/* Folder header: a one-line summary; the terms and the
                    buy/sell panel only render when the folder is open. */}
                <TouchableOpacity
                  style={s.folderHeader}
                  onPress={() => toggleOrder(o)}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isExpanded }}
                  accessibilityLabel={`${o.type === 'limit_buy' ? t('order.buy') : t('order.sell')} ${o.giveAmount} ${o.giveToken}`}
                  testID={`p2p-order-${i}-toggle`}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={s.cardTitle} testID={`p2p-order-${i}-side`}>
                      {o.type === 'limit_buy' ? `${t('order.buy')} ` : `${t('order.sell')} `}{o.giveAmount} {o.giveToken}
                    </Text>
                    <Text style={s.sub}>{t('p2p.advertised', { amount: `${o.remainingGive ?? o.giveAmount} ${o.giveToken}` })}</Text>
                  </View>
                  {unit ? (
                    <Text style={[s.mono, { marginRight: 8 }]} testID={`p2p-order-${i}-unit`}>{unit} {o.wantCurrency}</Text>
                  ) : null}
                  <Text style={s.folderChevron}>{isExpanded ? '▾' : '▸'}</Text>
                </TouchableOpacity>
                {isExpanded ? (
                  <>
                <Text style={s.sub} testID={`p2p-order-${i}-limit`}>
                  {t('p2p.advertised', { amount: `${o.remainingGive ?? o.giveAmount} ${o.giveToken}` })} · {t('p2p.limit')}: {o.minOrder || '0'}–{o.maxOrder || o.wantAmount} {o.wantCurrency} · {t('p2p.rail')}: {(o.wantRails?.length ? o.wantRails : [o.wantRail]).map((r) => railLabel(t, r)).join(', ')}
                </Text>
                {fundsText ? (
                  <Text
                    style={[s.sub, { color: fundsBad ? theme.colors.accent.red : o.funds?.checked ? theme.colors.accent.emerald : theme.colors.text.secondary }]}
                    testID={`p2p-order-${i}-funds`}
                  >
                    {fundsText}
                  </Text>
                ) : null}
                <Text style={s.sub} testID={`p2p-order-${i}-total`}>
                  {t('p2p.total')}: {o.wantAmount} {o.wantCurrency} · {t('p2p.giveChain')}: {o.giveChain}{o.timeLimit ? ` · ${o.timeLimit} min` : ''}
                </Text>
                {o.createdAt ? (
                  <Text style={s.sub} testID={`p2p-order-${i}-time`}>
                    {t('p2p.listed', { time: formatDateTimeZone(Math.floor(o.createdAt / 1000)) })}
                    {o.validUntil ? ` · ${t('p2p.expires', { time: formatDateTimeZone(o.validUntil) })}` : ''}
                  </Text>
                ) : null}
                {o.remarks ? <Text style={s.subMono} testID={`p2p-order-${i}-remarks`}>{o.remarks}</Text> : null}
                <View style={s.didRow}>
                  <Text style={[s.subMono, s.didText]} testID={`p2p-order-${i}-did`}>{shortDid(o.sellerDid)}</Text>
                  <TouchableOpacity
                    onPress={() => copyValue(o.sellerDid)}
                    style={s.copyBtn}
                    accessibilityRole="button"
                    accessibilityLabel={t('receive.copy')}
                    testID={`p2p-order-${i}-copy-did`}
                  >
                    <Text style={s.copyText}>{t('receive.copy')}</Text>
                  </TouchableOpacity>
                </View>
                {o.sellerReputation ? (
                  <Text style={s.sub} testID={`p2p-order-${i}-rep`}>
                    {'★'.repeat(tierStars(o.sellerReputation.tier))}
                    {'☆'.repeat(3 - tierStars(o.sellerReputation.tier))}{' '}
                    {t('p2p.rep', {
                      trades30d: o.sellerReputation.trades30d,
                      trades: o.sellerReputation.trades,
                      pct: Math.round(o.sellerReputation.completionRate * 100),
                    })}
                    {o.sellerReputation.cancelledBySelf30d
                      ? ` · ${t('p2p.repCancels', { count: o.sellerReputation.cancelledBySelf30d })}`
                      : ''}
                  </Text>
                ) : null}
                {o.sellerReputation?.unsafe ? (
                  <Text style={[s.sub, { color: theme.colors.accent.red }]} testID={`p2p-order-${i}-unsafe`}>
                    {t('p2p.unsafeSeller')}
                  </Text>
                ) : null}
                {own && o.status === 'ACTIVE' ? (
                  <View style={s.actions}>
                    <Action label={t('p2p.cancelOrder')} color={theme.colors.accent.red} onPress={() => submitCancel(o)} disabled={busy} testID={`p2p-cancel-order-${i}`} />
                  </View>
                ) : null}
                {selected?.orderId === o.orderId && !own ? (
                  <View style={s.buyPanel}>
                    <Field
                      label={t('p2p.giveAmount')}
                      value={buyFill}
                      onChange={(v) => {
                        setBuyFill(v);
                        const unit = Number(o.wantAmount) / Number(o.giveAmount);
                        setBuyFillFiat(unit > 0 && Number(v) > 0 ? String(Number((Number(v) * unit).toFixed(8))) : '');
                      }}
                      placeholder={o.remainingGive ?? o.giveAmount}
                      keyboardType="decimal-pad" mono testID="p2p-buy-fill"
                    />
                    <Field
                      label={t('p2p.total')}
                      value={buyFillFiat}
                      onChange={(v) => {
                        setBuyFillFiat(v);
                        const unit = Number(o.wantAmount) / Number(o.giveAmount);
                        setBuyFill(unit > 0 && Number(v) > 0 ? String(Number((Number(v) / unit).toFixed(8))) : v);
                      }}
                      placeholder={o.wantAmount}
                      keyboardType="decimal-pad" mono testID="p2p-buy-fill-fiat"
                    />
                    {o.type !== 'limit_buy' ? (
                      <Field label={t('p2p.receiveAddress')} value={buyRecv} onChange={setBuyRecv} placeholder={publicInfo?.address ?? ''} testID="p2p-buy-recv" />
                    ) : null}
                    {(o.wantRails?.length ?? 0) > 1 ? (
                      <View style={s.field}>
                        <Text style={s.fieldLabel}>{t('p2p.rail')}</Text>
                        <View style={s.chips}>
                          {(o.wantRails ?? [o.wantRail]).map((rail) => (
                            <TouchableOpacity
                              key={rail}
                              style={[s.chip, chosenRail === rail && { backgroundColor: theme.colors.primarySoft, borderColor: theme.colors.primary }]}
                              onPress={() => setChosenRail(rail)}
                              testID={`p2p-buy-rail-${rail}`}
                              accessibilityRole="button"
                              accessibilityState={{ selected: chosenRail === rail }}
                            >
                              <Text style={[s.chipText, { color: chosenRail === rail ? theme.colors.primary : theme.colors.text.secondary }]}>{railLabel(t, rail)}</Text>
                            </TouchableOpacity>
                          ))}
                        </View>
                      </View>
                    ) : null}
                    <Text
                      style={[s.sub, !fill.ok && { color: theme.colors.accent.red }]}
                      accessibilityLiveRegion="polite"
                      testID="p2p-fill-feedback"
                    >
                      {fill.ok ? t('p2pFill.preview', { amount: fill.fill, token: o.giveToken, fiat: fill.fiat, currency: o.wantCurrency }) : fillError(fill, o)}
                    </Text>
                    <TouchableOpacity
                      style={[s.btn, { backgroundColor: theme.colors.accent.emerald, opacity: busy || !fill.ok || fundsBad || needsRecv ? 0.5 : 1 }]}
                      onPress={() => submitBuy(o)} disabled={busy || !fill.ok || fundsBad || needsRecv}
                      accessibilityRole="button" accessibilityState={{ disabled: busy || !fill.ok || fundsBad || needsRecv }}
                      testID="p2p-buy-confirm"
                    >
                      <Text style={s.btnText}>{o.type === 'limit_buy' ? t('order.sell') : t('p2p.buy')}</Text>
                    </TouchableOpacity>
                  </View>
                ) : null}
                  </>
                ) : null}
              </View>
              );
            })}
        </>
      ) : !identity ? (
        <Text style={s.emptyText} testID="p2p-need-unlock">{t('p2p.identityUnavailable')}</Text>
      ) : (
        <>
          {createOrderCard}
          <View style={s.card} testID="p2p-profile-card">
            <Text style={s.cardTitle}>{t('p2p.profileTitle')}</Text>
            <Text style={s.sub}>{t('p2p.channelPrivate')}</Text>
            <View style={s.chips}>
              {enabledProfileMethods.map((m) => (
                <TouchableOpacity
                  key={m}
                  style={[s.chip, profileMethod === m && { backgroundColor: theme.colors.primarySoft, borderColor: theme.colors.primary }]}
                  onPress={() => setProfileMethod(m)}
                  disabled={busy}
                  testID={`p2p-profile-method-${m}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: profileMethod === m }}
                >
                  <Text style={[s.chipText, { color: profileMethod === m ? theme.colors.primary : theme.colors.text.secondary }]}>{railLabel(t, m)}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <Field label={t('p2p.profileName')} value={profileName} onChange={setProfileName} testID="p2p-profile-name" />
            <Field
              label={t('p2p.profileAccount')}
              value={profileAccount}
              onChange={setProfileAccount}
              placeholder={profileMethod === 'stripe' ? 'name@example.com' : undefined}
              keyboardType={profileMethod === 'stripe' ? 'email-address' : undefined}
              testID="p2p-profile-account"
            />
            {profileMethod === 'bank' ? (
              <Field label={t('p2p.profileBank')} value={profileBank} onChange={setProfileBank} testID="p2p-profile-bank" />
            ) : null}
            {railUsesQr(profileMethod) ? (
              <View style={s.field} testID="p2p-profile-qr">
                <Text style={s.fieldLabel}>{t('p2p.profileQr')}</Text>
                {profileQr ? (
                  <>
                    <Image
                      source={{ uri: profileQr }}
                      style={s.instrQr}
                      testID="p2p-profile-qr-preview"
                    />
                    <TouchableOpacity
                      style={[s.chip, { alignSelf: 'center', marginTop: 8 }]}
                      onPress={() => setProfileQr('')}
                      disabled={busy}
                      testID="p2p-profile-qr-remove"
                    >
                      <Text style={[s.chipText, { color: theme.colors.accent.red }]}>
                        {t('p2p.profileQrRemove')}
                      </Text>
                    </TouchableOpacity>
                  </>
                ) : null}
                <TouchableOpacity
                  style={[s.chip, { alignSelf: 'flex-start', marginTop: 8 }]}
                  onPress={() => void pickProfileQr()}
                  disabled={busy}
                  testID="p2p-profile-qr-pick"
                >
                  <Text style={[s.chipText, { color: theme.colors.primary }]}>
                    {t('qr.pickImage')}
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}
            <TouchableOpacity style={[s.btn, { backgroundColor: theme.colors.primary }]} onPress={saveProfileForm} disabled={busy} testID="p2p-profile-save">
              <Text style={s.btnText}>{t('p2p.profileSave')}</Text>
            </TouchableOpacity>
            {profiles.length ? <Text style={s.sub}>{profiles.map((p) => railLabel(t, p.method)).join(' · ')}</Text> : null}
          </View>

          {verifySwap && identity ? (
            <PhoneVerifyCard
              id={identity}
              swap={verifySwap}
              autoReleaseOn={caps?.autoReleaseOn ?? 'off'}
              onStatus={(text) => setNotice({ ok: true, text })}
              onClose={() => setVerifySwap(null)}
              onDone={() => { setVerifySwap(null); void reload(); }}
            />
          ) : null}

          {loading ? <ActivityIndicator color={theme.colors.primary} style={s.loader} />
            : swaps.length === 0 ? <Text style={s.emptyText}>{t('p2p.emptyMine')}</Text>
            : swaps.map((sw, i) => (
              <SwapCard
                key={sw.swapId}
                swap={sw}
                myDid={myDid}
                busy={busy}
                txHash={txHashes[sw.swapId] ?? ''}
                onTxHash={(v) => setTxHashes((m) => ({ ...m, [sw.swapId]: v }))}
                txId={txIds[sw.swapId] ?? ''}
                onTxId={(v) => setTxIds((m) => ({ ...m, [sw.swapId]: v }))}
                onCopy={copyValue}
                defaultReceiveAddress={publicInfo?.address ?? ''}
                onFixAddress={(address) => fixReceiveAddress(sw, address)}
                onLock={() => lockAndPresign(sw)}
                onFundLock={() => fundEscrowAndLock(sw)}
                onExpire={() => runTransition(sw, 'expire')}
                onRefund={() => refundEscrow(sw)}
                onRelease={() => releaseEscrow(sw)}
                onPresign={() => presignNow(sw)}
                onCancel={() => runTransition(sw, 'cancel')}
                onInstructions={() => showInstructions(sw)}
                onRevalidate={() => revalidateInstructions(sw)}
                instructionsBusy={!!instructionLoading[sw.swapId]}
                suspensionEpoch={suspensionEpoch}
                onPaid={() => submitPaid(sw)}
                onConfirm={() => confirmReceived(sw)}
                onDispute={() => doDispute(sw)}
                onVerify={() => setVerifySwap(sw)}
                instruction={instructions[sw.swapId]}
                index={i}
                autoReleaseOn={caps?.autoReleaseOn ?? 'off'}
              />
            ))}
        </>
      )}
    </ScrollView>
  );
}

function TabButton({ label, active, onPress, testID }: { label: string; active: boolean; onPress: () => void; testID: string }) {
  const { theme } = useUnistyles();
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[s.tab, active && { backgroundColor: theme.colors.primarySoft, borderColor: theme.colors.primary }]}
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
    >
      <Text style={[s.tabText, { color: active ? theme.colors.primary : theme.colors.text.secondary }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function Field({ label, value, onChange, placeholder, keyboardType, mono, testID }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string;
  keyboardType?: 'default' | 'decimal-pad' | 'email-address'; mono?: boolean; testID?: string;
}) {
  const { theme } = useUnistyles();
  return (
    <View style={s.field}>
      <Text style={s.fieldLabel}>{label}</Text>
      <TextInput
        style={[s.input, mono && { fontFamily: MONO_FONT }]}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.text.secondary}
        keyboardType={keyboardType ?? 'default'}
        autoCapitalize="none"
        autoCorrect={false}
        testID={testID}
      />
    </View>
  );
}

function SwapCard({ swap, myDid, busy, instructionsBusy, suspensionEpoch, txHash, onTxHash, txId, onTxId, onCopy, defaultReceiveAddress, onFixAddress, onLock, onFundLock, onExpire, onRefund, onRelease, onPresign, onCancel, onInstructions, onRevalidate, onPaid, onConfirm, onDispute, onVerify, instruction, index, autoReleaseOn }: {
  swap: P2pSwap; myDid?: string; busy: boolean; instructionsBusy: boolean; suspensionEpoch: number; txHash: string; onTxHash: (v: string) => void;
  txId: string; onTxId: (v: string) => void; onCopy: (v: string) => void;
  defaultReceiveAddress: string; onFixAddress: (address: string) => void;
  onLock: () => void; onFundLock: () => void; onExpire: () => void; onRefund: () => void;
  onRelease: () => void; onPresign: () => void; onCancel: () => void;
  onInstructions: () => void; onRevalidate: () => void; onPaid: () => void; onConfirm: () => void; onDispute: () => void;
  onVerify: () => void;
  instruction?: CachedInstructions; index: number; autoReleaseOn: P2pAutoReleasePolicy;
}) {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const [recvDraft, setRecvDraft] = React.useState(defaultReceiveAddress);
  // The resume revalidation needs the latest handler without re-subscribing on
  // every parent render.
  const onRevalidateRef = React.useRef(onRevalidate);
  React.useEffect(() => { onRevalidateRef.current = onRevalidate; });
  const isSeller = !!myDid && swap.sellerDid === myDid;
  const isBuyer = !!myDid && swap.buyerDid === myDid;
  const isParty = isSeller || isBuyer;
  const cny = isCnyRail(swap.wantRail);
  const st = swap.status;
  // The engine refuses confirm over an open dispute or a refund arbitration
  // (`frozen`), so the action must not be offered there.
  const confirmFrozen =
    (!!swap.dispute && swap.dispute !== 'RESOLVED') || swap.disputeOutcome === 'refund';
  // The seller funds `giveAmount` + the BIG escrow-spend fee so the buyer
  // receives the full amount (the spend burns the fee out of the UTXO).
  const deposit = sellerEscrowDeposit(swap.giveAmount ?? '', swap.giveToken);
  const depositFee = escrowDepositFee(swap.giveToken);
  // Re-render once a minute so the delayed-release action appears without a
  // manual refresh. Times are read at render (not from state): a response that
  // lands just after the deadline must render as expired immediately.
  const [, setClockTick] = React.useState(0);
  const now = Date.now();
  const nowMono = monotonicNow();
  React.useEffect(() => {
    if (!(isBuyer && cny)) return;
    const timer = setInterval(() => setClockTick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, [isBuyer, cny]);
  // A payment deadline must not wait for the once-a-minute re-render: re-render
  // at the earliest of the two device deadlines (re-arming if the timer fires a
  // hair early), and again on foreground (timers do not run while suspended).
  React.useEffect(() => {
    const deadline = instruction?.deadline;
    if (!deadline) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const remaining = Math.min(
        deadline.monoMs - monotonicNow(),
        deadline.wallMs - Date.now(),
      );
      // A malformed cached deadline is already rendered as the retry state;
      // never arm a timer with NaN (setTimeout would fire continuously).
      if (!Number.isFinite(remaining)) return;
      if (remaining <= 0) {
        setClockTick((n) => n + 1);
        return;
      }
      timer = setTimeout(arm, Math.min(remaining, 2_000_000_000));
    };
    arm();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [instruction?.deadline?.monoMs, instruction?.deadline?.wallMs]);
  React.useEffect(() => {
    // Only cards that actually hold payment details need the foreground check
    // (one listener per payable swap, not per swap in the list).
    if (!instruction) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      setClockTick((n) => n + 1);
      // The app may have been suspended since this copy was fetched, so its
      // deadline must be revalidated before it is shown again. The silent path
      // does not block signed actions; a failed refetch leaves the entry stale
      // → the retry state (never a payable QR).
      if (st === 'PAYMENT_PENDING') onRevalidateRef.current();
    });
    return () => sub.remove();
  }, [instruction, st]);
  // A card that mounts with a stale copy (for example after an encrypted wallet
  // was unlocked and this screen remounted) revalidates once per suspension —
  // but only while the app is active. A read must never start in the background
  // and later pass for a foreground check.
  const revalidatedEpoch = React.useRef(0);
  React.useEffect(() => {
    if (!instruction?.stale) return;
    if (st !== 'PAYMENT_PENDING') return;
    if (revalidatedEpoch.current === suspensionEpoch) return;
    const appState = AppState.currentState;
    if (appState && appState !== 'active') return;
    revalidatedEpoch.current = suspensionEpoch;
    onRevalidateRef.current();
  }, [instruction?.stale, st, suspensionEpoch]);
  // Optional evidence only: a buyer on a readable rail, after the seller is
  // overdue on the release, or while a dispute is open.
  const canDeviceVerify = isBuyer && deviceVerifyDue(swap, 'buyer', now);
  // The engine refuses to re-serve instructions past payBy and on a frozen
  // swap; the cached copy the screen already has must behave the same way. The
  // deadline is the dual-clock one translated at request time, so neither a
  // clock change nor a suspended device can extend it.
  const instructionsState = instruction
    ? instructionsVisibility({
        deadline: instruction.deadline,
        stale: instruction.stale,
        status: st,
        frozen: confirmFrozen,
        nowMono,
        nowWall: now,
      })
    : 'payable';

  return (
    <View style={s.card} testID={`p2p-swap-${index}`}>
      <View style={s.rowBetween}>
        <Text style={s.cardTitle}>{swap.giveAmount} {swap.giveToken} → {swap.wantAmount} {swap.wantCurrency}</Text>
        <Text
          style={[s.badge, { color: theme.colors.primary }]}
          testID={`p2p-swap-${index}-status`}
          {...({ dataSet: { status: st } } as { dataSet: { status: string } })}
        >
          {STATUS_KEYS[st] ? t(STATUS_KEYS[st]) : st}
        </Text>
      </View>
      <Text style={s.subMono}>{swap.swapId}</Text>
      <Text style={s.sub}>{t('p2p.giveChain')}: {swap.giveChain ?? '-'} · {swap.wantRail ? railLabel(t, swap.wantRail) : '-'}</Text>
      {swap.escrowAddress ? (
        <View style={s.didRow}>
          <Text style={[s.sub, s.didText]} testID={`p2p-swap-${index}-escrow`}>
            {t('p2p.escrowAddress')}: {swap.escrowAddress}
          </Text>
          <TouchableOpacity
            onPress={() => onCopy(swap.escrowAddress!)}
            style={s.copyBtn}
            accessibilityRole="button"
            accessibilityLabel={t('receive.copy')}
            testID={`p2p-swap-${index}-copy-escrow`}
          >
            <Text style={s.copyText}>{t('receive.copy')}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {swap.remark && (st === 'PAYMENT_PENDING' || st === 'PAYMENT_CLAIMED') ? (
        <Text style={s.subMono}>{t('p2p.remark')}: {swap.remark}</Text>
      ) : null}
      {/* The swap record omits the release address, so an old projection rebuild
          can lose it. The buyer (and only the buyer) can save it again. */}
      {isBuyer && swap.hasReceiveAddress === false &&
      ['ESCROW_LOCKED', 'PAYMENT_PENDING', 'PAYMENT_CLAIMED', 'PAYMENT_VERIFIED'].includes(st) ? (
        <View style={{ marginTop: 8 }}>
          <Text style={s.warn} testID={`p2p-swap-${index}-receive-missing`}>{t('p2p.fixAddressHint')}</Text>
          <Field
            label={t('p2p.receiveAddress')}
            value={recvDraft}
            onChange={setRecvDraft}
            testID={`p2p-swap-${index}-receive-fix`}
          />
          <Action
            label={t('p2p.aSaveAddress')}
            color={theme.colors.primary}
            onPress={() => onFixAddress(recvDraft.trim())}
            disabled={busy}
            testID={`p2p-swap-${index}-save-receive`}
          />
        </View>
      ) : null}
      {swap.dispute ? <Text style={s.sub}>{t('p2p.aDispute')}: {swap.dispute}{swap.disputeOutcome ? ` (${swap.disputeOutcome})` : ''}</Text> : null}
      {isSeller && swap.presigned ? (
        <Text style={s.sub} testID={`p2p-swap-${index}-presigned`}>{t('p2p.presigned')}</Text>
      ) : null}

      {/* CNY payment instructions the buyer must transfer to (party-scoped, engine-signed). */}
      {isBuyer && instruction && (st === 'PAYMENT_PENDING' || st === 'PAYMENT_CLAIMED') ? (
        <View style={s.instructions} testID={`p2p-swap-${index}-instructions-panel`}>
          <Text style={s.instructionsTitle}>{t('p2p.instructionsTitle')}</Text>
          {/* Past payBy the sweep may refund at any moment, and a dispute
              freezes the trade: never invite a new payment in either case. A
              buyer who already claimed keeps the details (their claim is what
              matters then). */}
          {instructionsState === 'paused' ? (
            <Text style={s.warn} testID={`p2p-swap-${index}-instructions-paused`}>{t('p2p.instructionsPaused')}</Text>
          ) : instructionsState === 'invalid' ? (
            <>
              <Text style={s.warn} testID={`p2p-swap-${index}-instructions-invalid`}>{t('p2p.instructionsUnavailable')}</Text>
              {/* The cached copy is unusable, so "refresh the swap list" cannot
                  recover it: refetch this swap's instructions explicitly. */}
              <Action
                label={t('p2p.aInstructions')}
                color={theme.colors.accent.emerald}
                onPress={onInstructions}
                disabled={instructionsBusy}
                testID={`p2p-swap-${index}-instructions-retry`}
              />
            </>
          ) : instructionsState === 'expired' ? (
            <>
              <Text style={s.warn} testID={`p2p-swap-${index}-instructions-expired`}>{t('p2p.instructionsExpired')}</Text>
              <Text style={s.sub}>{t('p2p.payBy')}: {formatDateTimeZone(instruction.payBy)}</Text>
            </>
          ) : (
            <>
              <Text style={s.instrLine}>{t('p2p.profileName')}: {instruction.accountName}</Text>
              <Text style={s.instrLine}>
                {instruction.bankName ? `${t('p2p.profileBank')}: ${instruction.bankName} · ` : ''}
                {t('p2p.profileAccount')}: {instruction.account}
              </Text>
              <Text style={s.instrAmount}>{instruction.amount} {instruction.currency}</Text>
              <Text style={s.instrLine}>{t('p2p.remark')}: {instruction.remark}</Text>
              <Text style={s.sub}>{t('p2p.payBy')}: {formatDateTimeZone(instruction.payBy)}</Text>
              {instruction.qr ? <Image source={{ uri: instruction.qr }} style={s.instrQr} /> : null}
            </>
          )}
        </View>
      ) : null}

      {/* Cancelling a matched swap is a walk-away: it counts in your rating. */}
      {((isSeller && (st === 'MATCHED' || st === 'ESCROW_LOCKED')) ||
        (isBuyer && (st === 'ESCROW_LOCKED' || st === 'PAYMENT_PENDING'))) ? (
        <Text style={s.warn} testID={`p2p-swap-${index}-cancel-warn`}>
          {isSeller ? t('p2p.sellerCancelWarn') : t('p2p.buyerCancelWarn')}
        </Text>
      ) : null}

      {isSeller && (st === 'MATCHED' || st === 'ESCROW_LOCKED' || st === 'PAYMENT_PENDING' || st === 'PAYMENT_CLAIMED') ? (
        <View style={s.actions}>
          {st === 'MATCHED' ? (
            <>
              <Action
                label={t('p2p.aFundLock')}
                color={theme.colors.accent.emerald}
                onPress={onFundLock}
                disabled={busy}
                testID={`p2p-swap-${index}-fund-lock`}
              />
              <Text style={s.hint} testID={`p2p-swap-${index}-lock-hint`}>
                {t('p2p.lockHint', {
                  amount: deposit,
                  token: swap.giveToken,
                  chain: swap.giveChain ?? 'L0',
                })}
              </Text>
              {depositFee !== '0' ? (
                <Text style={s.hint} testID={`p2p-swap-${index}-fee-hint`}>
                  {t('p2p.escrowFeeNote', {
                    fee: P2P_BIG_FEE,
                    amount: swap.giveAmount,
                    token: swap.giveToken,
                  })}
                </Text>
              ) : null}
              <Field label="txHash" value={txHash} onChange={onTxHash} testID={`p2p-swap-${index}-txhash`} />
              <Action label={t('p2p.aLock')} color={theme.colors.primary} onPress={onLock} disabled={busy} testID={`p2p-swap-${index}-lock`} />
            </>
          ) : null}
          {st !== 'MATCHED' && !swap.presigned ? (
            <Action label={t('p2p.aPresign')} color={theme.colors.primary} onPress={onPresign} disabled={busy} testID={`p2p-swap-${index}-presign`} />
          ) : null}
          {st === 'ESCROW_LOCKED' || st === 'PAYMENT_PENDING' ? (
            <Action label={t('p2p.aExpire')} color={theme.colors.accent.red} onPress={onExpire} disabled={busy} testID={`p2p-swap-${index}-expire`} />
          ) : null}
          {/* The seller may confirm as soon as the money is visible on their
              own statement — the buyer's “I have paid” claim is not required
              (`POST /swaps/:id/confirm` accepts PAYMENT_PENDING, and that is
              the rescue hatch for a paid-but-unclaimed transfer). */}
          {cny && !confirmFrozen && (st === 'PAYMENT_CLAIMED' || st === 'PAYMENT_PENDING') ? (
            <>
              <Text style={s.warn} testID={`p2p-swap-${index}-confirm-warn`}>{t('p2p.confirmWarn')}</Text>
              <Action label={t('p2p.aConfirm')} color={theme.colors.accent.emerald} onPress={onConfirm} disabled={busy} testID={`p2p-swap-${index}-confirm`} />
            </>
          ) : null}
          {st === 'MATCHED' || st === 'ESCROW_LOCKED' ? (
            <Action label={t('p2p.aCancel')} color={theme.colors.text.secondary} onPress={onCancel} disabled={busy} testID={`p2p-swap-${index}-cancel`} />
          ) : null}
        </View>
      ) : null}

      {isSeller && (st === 'PAYMENT_CLAIMED' || st === 'PAYMENT_VERIFIED') ? (
        <Text style={s.warn} testID={`p2p-swap-${index}-release-warn`}>{t('p2p.releaseWarn')}</Text>
      ) : null}

      {isSeller && st === 'EXPIRED' ? (
        <View style={s.actions}>
          <Action label={t('p2p.aRefund')} color={theme.colors.accent.red} onPress={onRefund} disabled={busy} testID={`p2p-swap-${index}-refund`} />
        </View>
      ) : null}

      {isBuyer && st === 'ESCROW_LOCKED' ? (
        <View style={s.actions}>
          <Action label={t('p2p.aInstructions')} color={theme.colors.accent.emerald} onPress={onInstructions} disabled={instructionsBusy} testID={`p2p-swap-${index}-instructions`} />
          <Action label={t('p2p.aCancel')} color={theme.colors.text.secondary} onPress={onCancel} disabled={busy} testID={`p2p-swap-${index}-cancel`} />
        </View>
      ) : null}

      {/* Before a claim the buyer ("I never paid") may still walk away. */}
      {isBuyer && st === 'PAYMENT_PENDING' ? (
        <View style={s.actions}>
          <Action label={t('p2p.aCancel')} color={theme.colors.text.secondary} onPress={onCancel} disabled={busy} testID={`p2p-swap-${index}-cancel`} />
        </View>
      ) : null}

      {/* Settlement closure: either party co-signs the release once fiat is verified. */}
      {isParty && st === 'PAYMENT_VERIFIED' ? (
        <View style={s.actions}>
          <Action label={t('p2p.aRelease')} color={theme.colors.accent.emerald} onPress={onRelease} disabled={busy} testID={`p2p-swap-${index}-release`} />
        </View>
      ) : null}

      {isBuyer && cny && st === 'PAYMENT_PENDING' ? (
        <View>
          {!instruction ? (
            <View style={s.actions}>
              <Action label={t('p2p.aInstructions')} color={theme.colors.accent.emerald} onPress={onInstructions} disabled={instructionsBusy} testID={`p2p-swap-${index}-instructions`} />
            </View>
          ) : null}
          <Field label={t('p2p.txId')} value={txId} onChange={onTxId} testID={`p2p-swap-${index}-txid`} />
          <View style={s.actions}>
            <Action label={t('p2p.aPaid')} color={theme.colors.accent.emerald} onPress={onPaid} disabled={busy} testID={`p2p-swap-${index}-proof`} />
          </View>
        </View>
      ) : null}

      {/* Device-side verification (docs/p2p.md §12): read this party's own rail
          app through the phone they paired, then sign and submit the verdict. */}
      {canDeviceVerify ? (
        <>
          <View style={s.actions}>
            <Action label={t('p2pdev.title')} color={theme.colors.accent.purple} onPress={onVerify} disabled={busy} testID={`p2p-swap-${index}-verify`} />
          </View>
          <Text style={s.hint} testID={`p2p-swap-${index}-verify-delayed`}>{t('p2pdev.delayedHint')}</Text>
          {/* The auto-release policy decides whether a read confirms or is only
              evidence — surface the default (`off`) so the tap has no surprise. */}
          {autoReleaseOn === 'off' ? (
            <Text style={s.hint} testID={`p2p-swap-${index}-verify-evidence`}>{t('p2pdev.policyOff')}</Text>
          ) : null}
        </>
      ) : null}

      {isParty && (st === 'PAYMENT_PENDING' || st === 'PAYMENT_CLAIMED') ? (
        <View style={s.actions}>
          <Action label={t('p2p.aDispute')} color={theme.colors.accent.red} onPress={onDispute} disabled={busy} testID={`p2p-swap-${index}-dispute`} />
        </View>
      ) : null}
    </View>
  );
}

function Action({ label, color, onPress, disabled, testID }: {
  label: string; color: string; onPress: () => void; disabled?: boolean; testID?: string;
}) {
  return (
    <TouchableOpacity style={[s.action, { borderColor: color }]} onPress={onPress} disabled={disabled} testID={testID}>
      <Text style={[s.actionText, { color }]}>{label}</Text>
    </TouchableOpacity>
  );
}

const s = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.groupped.background },
  content: { padding: 16, paddingBottom: 40 },
  centered: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: theme.colors.groupped.background, padding: 24 },
  emptyText: { fontSize: 14, color: theme.colors.text.secondary, textAlign: 'center', marginTop: 24 },
  loader: { marginTop: 24 },
  bookToolbar: { marginBottom: 12 },
  bookSearchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bookSearchInput: { flex: 1, minWidth: 0 },
  bookClear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  tabs: { flexDirection: 'row', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' },
  tab: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border },
  tabText: { fontSize: 14, fontWeight: '600' },
  refreshBtn: { marginLeft: 'auto', paddingHorizontal: 8, paddingVertical: 8 },
  linkBtn: { paddingHorizontal: 8, paddingVertical: 8 },
  guideRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  refreshText: { fontSize: 13, fontWeight: '600' },
  card: { backgroundColor: theme.colors.groupped.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 16, marginBottom: 12 },
  folderHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  folderChevron: { fontSize: 16, color: theme.colors.text.secondary, paddingHorizontal: 4 },
  cardTitle: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  mono: { fontSize: 14, fontFamily: MONO_FONT, color: theme.colors.text.primary },
  sub: { fontSize: 12, color: theme.colors.text.secondary, marginTop: 6 },
  hint: { fontSize: 11, color: theme.colors.text.secondary, marginTop: 4 },
  subMono: { fontSize: 11, color: theme.colors.text.secondary, marginTop: 4, fontFamily: MONO_FONT },
  didRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  didText: { flexShrink: 1, marginTop: 0, fontFamily: MONO_FONT, fontSize: 11, color: theme.colors.text.secondary },
  copyBtn: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.primary },
  copyText: { fontSize: 11, color: theme.colors.primary, fontWeight: '600' },
  badge: { fontSize: 12, fontWeight: '700', flexShrink: 1, textAlign: 'right', marginLeft: 8 },
  buyPanel: { marginTop: 12, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 12 },
  field: { marginTop: 10 },
  fieldLabel: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary, marginBottom: 4 },
  input: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.groupped.background, color: theme.colors.text.primary, borderRadius: 8, padding: 10, fontSize: 14 },
  btn: { borderRadius: 10, paddingVertical: 12, alignItems: 'center', marginTop: 14 },
  btnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '600' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  action: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 14, paddingVertical: 8 },
  actionText: { fontSize: 13, fontWeight: '600' },
  chips: { flexDirection: 'row', gap: 8, marginTop: 4, flexWrap: 'wrap' },
  chip: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6 },
  chipActive: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  chipText: { fontSize: 13, fontWeight: '600' },
  chipTextActive: { color: '#FFFFFF' },
  chipSub: { fontSize: 11, color: theme.colors.text.secondary, marginTop: 2 },
  chipSubActive: { color: '#FFFFFF', opacity: 0.85 },
  notice: { borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 12, backgroundColor: theme.colors.groupped.surface },
  noticeText: { fontSize: 13, fontWeight: '600' },
  instructions: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 12, marginTop: 12, backgroundColor: theme.colors.groupped.background },
  instructionsTitle: { fontSize: 13, fontWeight: '700', color: theme.colors.text.primary, marginBottom: 6 },
  instrLine: { fontSize: 13, color: theme.colors.text.primary, marginTop: 3, fontFamily: MONO_FONT },
  instrAmount: { fontSize: 17, fontWeight: '700', color: theme.colors.text.primary, marginTop: 6, fontFamily: MONO_FONT },
  instrQr: { width: 160, height: 160, marginTop: 10, alignSelf: 'center', borderRadius: 8 },
  warn: { fontSize: 12, color: theme.colors.accent.red, marginTop: 10, width: '100%' },
}));
