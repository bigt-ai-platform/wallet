import * as React from 'react';
import {
  ActivityIndicator, AppState, Linking, ScrollView, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native-unistyles';
import * as Clipboard from 'expo-clipboard';
import { useWallet } from '@/state/wallet';
import { ethereumKey } from '@/lib/walletKeys';
import { useTransactionConfirm } from '@/components/TransactionConfirm';
import WalletUnlock from '@/components/WalletUnlock';
import QrScannerModal from '@/components/QrScannerModal';
import {
  accountFromPrivateKey, assetsOf, FeeExceedsApprovalError, getFeeData,
  InsufficientNativeBalanceError, InsufficientTokenBalanceError,
  loadBalances, prepareNativeTransfer, prepareTokenTransfer, sendNativeTransfer, sendReplacement,
  sendTokenTransfer, TransferWouldFailError, waitForReceipt,
  type EthAsset, type GasPreset, type PreparedTransfer,
} from '@/services/eth';
import {
  clearSettledWithdrawals, deleteAddress, listSavedAddresses, listWithdrawals,
  recordWithdrawal, saveAddress, setWithdrawalStatus, updateWithdrawalRecord,
} from '@/services/withdrawLocal';
import {
  canReplace, hasSettledWithdrawals, isFirstTimeRecipient, pendingOnChain, withdrawalChainId,
  withdrawalStateKey,
  type SavedAddress, type WithdrawalRecord,
} from '@/lib/withdrawLocal';
import { getEthChain } from '@/services/ethRpc';
import { notifyWithdrawalOnce, reconcileWithdrawals } from '@/services/ethActivity';
import { ethExplorerTx, findEthChainById } from '@/lib/eth/chains';
import { formatUnits, parseUnits, shortAddress } from '@/lib/eth/units';
import { detectAddressFamily, isAddress, requireAddress, sameAddress } from '@/lib/eth/address';
import { planWithdrawScan } from '@/lib/eth/scan';
import { replacementFees } from '@/lib/eth/fees';
import { MONO_FONT } from '@/constants/fonts';

/** Plain decimal string (no grouping) that `parseUnits` accepts back. */
function toPlainUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const frac = (raw % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${raw / base}.${frac}` : `${raw / base}`;
}

/**
 * Withdraw (exchange style): Select Asset -> Select Network -> address, amount,
 * network fee, review. Same signer as the Ethereum screen; this is the focused
 * counterpart of the Deposit page.
 */

type Step = 'asset' | 'network' | 'form';

/** Navigation helper: the generated typed-route union lags behind new screens. */
type RouteTarget = Parameters<ReturnType<typeof useRouter>['push']>[0];

export default function WithdrawScreen() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  // `to` lets the external-asset deposit card open this form prefilled with
  // the issuer's custody address (the ETH funding leg).
  const params = useLocalSearchParams<{ symbol?: string; to?: string }>();
  const confirmTx = useTransactionConfirm();
  const { isUnlocked, getUnlockedWallet } = useWallet();
  const locale = i18n.language || 'en';

  const wallet = getUnlockedWallet();
  // Dual-key wallets sign Ethereum with their EC key, whatever the primary
  // (Bigt-Ai) key type is.
  const ethKey = wallet ? ethereumKey(wallet) : null;
  const privateKey = ethKey?.privateKey;
  const isEc = !!ethKey;
  const account = React.useMemo(
    () => (privateKey ? accountFromPrivateKey(privateKey) : ''),
    [privateKey]
  );

  const [chain, setChain] = React.useState(() => getEthChain());
  const assets = assetsOf(chain);
  // A route param (e.g. the Ethereum screen's Withdraw button) opens the form
  // for that asset directly.
  const initialAsset = assets.find((a) => a.symbol === params.symbol) ?? null;
  const [step, setStep] = React.useState<Step>(initialAsset ? 'form' : 'asset');
  const [asset, setAsset] = React.useState<EthAsset | null>(initialAsset);
  // `null` is "could not read", not zero: an RPC failure must not look like an
  // empty wallet (Max would be 0 and every send "insufficient").
  const [balances, setBalances] = React.useState<Record<string, bigint | null>>({});
  const [loading, setLoading] = React.useState(false);

  const [to, setTo] = React.useState(params.to ?? '');
  const [amount, setAmount] = React.useState('');
  const [preset, setPreset] = React.useState<GasPreset>('standard');
  const [prepared, setPrepared] = React.useState<PreparedTransfer | null>(null);
  const [preparing, setPreparing] = React.useState(false);
  const [feeTick, setFeeTick] = React.useState(0);
  const [sending, setSending] = React.useState(false);
  const [wouldFail, setWouldFail] = React.useState('');
  const [qrOpen, setQrOpen] = React.useState(false);
  const [replacing, setReplacing] = React.useState('');
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  // Persisted across restarts (device storage).
  const [history, setHistory] = React.useState<WithdrawalRecord[]>(() => listWithdrawals());
  const [saved, setSaved] = React.useState<SavedAddress[]>(() => listSavedAddresses());
  const [saveOpen, setSaveOpen] = React.useState(false);
  const [saveLabel, setSaveLabel] = React.useState('');

  // A network switch must not keep an asset from the previous chain. Sepolia
  // has no bridged USDT, so the stale mainnet row ended every send in "Balance
  // unavailable"; fall back to the same symbol on the new chain, else restart
  // at the asset step.
  React.useEffect(() => {
    if (!asset) return;
    const current = assetsOf(chain);
    if (current.some((a) => a.key === asset.key)) return;
    const sameSymbol = current.find((a) => a.symbol === asset.symbol) ?? null;
    setAsset(sameSymbol);
    setPrepared(null);
    setWouldFail('');
    if (!sameSymbol) setStep('asset');
  }, [asset, chain]);

  const refreshBalances = React.useCallback(async () => {
    if (!account) return;
    setLoading(true);
    try {
      const rows = await loadBalances(account, chain);
      const next: Record<string, bigint | null> = {};
      for (const row of rows) next[row.asset.key] = row.raw;
      setBalances(next);
    } catch {
      // The whole read failed (e.g. wrong chain): every balance is unknown.
      const next: Record<string, bigint | null> = {};
      for (const a of assetsOf(chain)) next[a.key] = null;
      setBalances(next);
    } finally {
      setLoading(false);
    }
  }, [account, chain]);

  // Balances are needed on every step (a route param can open the form
  // directly, skipping the asset picker).
  React.useEffect(() => {
    void refreshBalances();
  }, [refreshBalances]);

  // Returning from the confirm sheet, Settings (network switch) or another
  // screen re-reads the selected chain and balances instead of showing values
  // from the previous visit. The first focus is the mount, already covered above.
  const firstFocus = React.useRef(true);
  useFocusEffect(React.useCallback(() => {
    if (firstFocus.current) {
      firstFocus.current = false;
      return;
    }
    setChain(getEthChain());
    void refreshBalances();
  }, [refreshBalances]));

  const balanceOf = (a: EthAsset): bigint | null => balances[a.key] ?? null;
  const nativeBalance = balances.native ?? null;
  // Pending state is scoped to this signing account: another wallet's row must
  // not block this one, and Speed up / Cancel must never re-sign its nonce.
  const pendingRows = pendingOnChain(history, chain.chainId, account);
  // Only offer Clear when it would actually remove a settled row of this
  // account/chain; pending rows are kept on purpose.
  const canClearHistory = hasSettledWithdrawals(history, chain.chainId, account);

  const toTrimmed = to.trim();
  // Checksum validation can reject a mixed-case look-alike; the render path
  // must not throw for it (submit reports the error instead).
  const checksummedTo = React.useMemo(() => {
    try {
      return toTrimmed ? requireAddress(toTrimmed) : '';
    } catch {
      return '';
    }
  }, [toTrimmed]);
  const family = detectAddressFamily(toTrimmed);
  const addressError = !toTrimmed
    ? ''
    : family === 'tron'
      ? t('withdraw.errTron')
      : family === 'bitcoin'
        ? t('withdraw.errBitcoin')
        : !isAddress(toTrimmed)
          ? t('eth.errAddress')
          : account && sameAddress(toTrimmed, account)
            ? t('eth.errSelf')
            : '';
  const firstTimeRecipient = !!toTrimmed
    && !addressError
    && isFirstTimeRecipient(history, saved, toTrimmed);

  const setMax = async () => {
    if (!asset) return;
    const bal = balanceOf(asset);
    if (bal === null) return;
    if (asset.token) {
      setAmount(toPlainUnits(bal, asset.decimals));
      return;
    }
    // Native: leave room for the worst-case fee (21000 gas x 1.2 headroom).
    try {
      const gas = prepared?.gasLimit ?? 25200n;
      const fee = await getFeeData(chain, preset);
      const max = bal - gas * fee.maxFeePerGas;
      setAmount(toPlainUnits(max > 0n ? max : 0n, asset.decimals));
    } catch {
      setAmount(toPlainUnits(bal, asset.decimals));
    }
  };

  const paste = async () => {
    const text = (await Clipboard.getStringAsync()).trim();
    if (text) setTo(text);
  };

  /** QR / EIP-681 prefill; a wrong chain or token is rejected, never coerced. */
  const applyScan = (content: string) => {
    setQrOpen(false);
    setError('');
    if (!asset) {
      setError(t('withdraw.scanInvalid'));
      return;
    }
    const plan = planWithdrawScan(content, asset, chain.chainId);
    if (plan.kind === 'error') {
      setError(plan.reason === 'wrong-chain'
        ? t('withdraw.scanWrongChain', { chain: chain.name })
        : plan.reason === 'wrong-token'
          ? t('withdraw.scanWrongToken')
          : t('withdraw.scanInvalid'));
      return;
    }
    setTo(plan.to);
    if (plan.kind === 'token' && plan.amount !== undefined) {
      setAmount(toPlainUnits(plan.amount, asset.decimals));
    }
    if (plan.kind === 'native' && plan.valueWei !== undefined && plan.valueWei > 0n) {
      setAmount(toPlainUnits(plan.valueWei, 18));
    }
  };

  // Fee preview, recomputed on every change (same rules as /ethereum).
  const feeGeneration = React.useRef(0);
  React.useEffect(() => {
    let cancelled = false;
    const generation = ++feeGeneration.current;
    // Reset immediately: when the address/amount is cleared the effect returns
    // before starting a request, and a previously cancelled request skips its
    // `finally` — without this the line stayed on "Estimating…" forever.
    setPreparing(false);
    setPrepared(null);
    setWouldFail('');
    if (!asset || !privateKey || !isAddress(toTrimmed) || addressError || !amount) return;
    let raw: bigint;
    try {
      raw = parseUnits(amount, asset.decimals);
    } catch {
      return;
    }
    if (raw <= 0n) return;
    setPreparing(true);
    const run = async () => {
      try {
        const req = { privateKeyHex: privateKey, to: toTrimmed, amount: raw, chain, preset };
        const next = asset.token
          ? await prepareTokenTransfer({ ...req, token: asset.token })
          : await prepareNativeTransfer(req);
        if (!cancelled && generation === feeGeneration.current) setPrepared(next);
      } catch (e) {
        if (cancelled || generation !== feeGeneration.current) return;
        setPrepared(null);
        // The chain says this transfer would revert. Keep the reason on screen
        // and keep Submit off instead of signing a transaction that burns gas.
        if (e instanceof TransferWouldFailError) setWouldFail(e.reason);
      } finally {
        if (!cancelled && generation === feeGeneration.current) setPreparing(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset?.key, toTrimmed, addressError, amount, preset, chain.id, privateKey, feeTick]);

  // A withdrawal can finalize while this screen is open (by this screen's
  // tracker, the app-wide watcher, or a nonce being consumed without a
  // receipt). Poll the reconciled history so a row resolved by the watcher is
  // never stuck at "pending" here, blocking Submit until a remount.
  React.useEffect(() => {
    if (!account) return undefined;
    let cancelled = false;
    const refresh = async () => {
      try {
        const { rows } = await reconcileWithdrawals(chain, account);
        if (!cancelled) setHistory(rows);
      } catch {
        // A transient RPC error: keep the last known history.
        if (!cancelled) setHistory(listWithdrawals());
      }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 5000);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => {
      cancelled = true;
      clearInterval(timer);
      subscription.remove();
    };
  }, [account, chain]);

  // Resolves the row for this screen and hands the notice through the shared
  // one-shot notifier: if the app-wide watcher already announced it (or gets
  // there first), the user still sees exactly one success/failure message.
  const track = async (row: WithdrawalRecord) => {
    const receipt = await waitForReceipt(row.hash, chain, { attempts: 45, intervalMs: 4000 });
    if (!receipt) {
      // Still pending (or already replaced): let nonce-aware reconciliation
      // decide instead of leaving a stale "pending" row in screen state.
      try {
        const { rows } = await reconcileWithdrawals(chain, account);
        setHistory(rows);
      } catch {
        /* keep the last known history */
      }
      return;
    }
    const status = receipt.status === 'success' ? 'success' : 'failed';
    setHistory(setWithdrawalStatus(row.hash, status));
    notifyWithdrawalOnce(row, status, account, chain.chainId);
  };

  const describeSendError = (e: unknown): string => {
    if (e instanceof InsufficientNativeBalanceError) {
      return t('withdraw.errGas', { symbol: chain.nativeSymbol });
    }
    if (e instanceof InsufficientTokenBalanceError) return t('eth.errInsufficient');
    const msg = (e as Error).message || '';
    return /own address/i.test(msg) ? t('eth.errSelf') : msg || t('eth.errSend');
  };

  /** Speed up / Cancel: replace the pending transaction at the same nonce. */
  const replacePending = async (row: WithdrawalRecord, kind: 'speedup' | 'cancel') => {
    if (!privateKey || replacing) return;
    if (!canReplace(row, account) || !row.nonce || !row.maxFeePerGas || !row.maxPriorityFeePerGas || !row.txTo) {
      setError(t('withdraw.errReplaceUnavailable'));
      return;
    }
    setReplacing(row.hash);
    setError('');
    setNotice('');
    try {
      const current = await getFeeData(chain, preset);
      const fee = replacementFees(
        {
          maxFeePerGas: BigInt(row.maxFeePerGas),
          maxPriorityFeePerGas: BigInt(row.maxPriorityFeePerGas),
        },
        current
      );
      const gasLimit = BigInt(row.gasLimit ?? '21000');
      const value = kind === 'cancel' ? 0n : BigInt(row.value ?? '0');
      const target = kind === 'cancel' ? account : row.txTo;
      const data = kind === 'cancel' ? '0x' : (row.data ?? '0x');
      const maxFeeWei = gasLimit * fee.maxFeePerGas;
      const approved = await confirmTx({
        title: t('eth.confirmTitle'),
        subtitle: kind === 'cancel'
          ? t('withdraw.cancelSubtitle', {
            fee: formatUnits(maxFeeWei, 18, locale),
            native: chain.nativeSymbol,
          })
          : t('withdraw.speedUpSubtitle', {
            fee: formatUnits(maxFeeWei, 18, locale),
            native: chain.nativeSymbol,
          }),
      });
      if (!approved) return;
      const sent = await sendReplacement({
        privateKeyHex: privateKey,
        chain,
        nonce: BigInt(row.nonce),
        to: target,
        value,
        data,
        gasLimit,
        fee,
        maxFeeWei,
      });
      // Keep the original pending: either it or its replacement will mine, and
      // nonce-aware reconciliation marks the loser. Marking the original
      // "replaced" now would lose its success notice if it was mined first.
      setHistory(updateWithdrawalRecord(row.hash, { replacedBy: sent.hash }));
      const next: WithdrawalRecord = {
        hash: sent.hash,
        symbol: row.symbol,
        amount: kind === 'cancel' ? '0' : row.amount,
        to: row.to,
        network: chain.name,
        at: Date.now(),
        status: 'pending',
        chainId: chain.chainId,
        from: sent.from,
        nonce: sent.nonce.toString(),
        gasLimit: sent.gasLimit.toString(),
        maxFeePerGas: sent.maxFeePerGas.toString(),
        maxPriorityFeePerGas: sent.maxPriorityFeePerGas.toString(),
        txTo: target,
        value: value.toString(),
        data,
        replaces: row.hash,
        // Preserve the original kind: a replacement for a deposit payment is
        // still a deposit (its confirmation must not be announced as a
        // withdrawal), while a cancel always becomes a cancel.
        kind: kind === 'cancel' ? 'cancel' : row.kind === 'deposit' ? 'deposit' : 'transfer',
      };
      setHistory(recordWithdrawal(next));
      setNotice(t('withdraw.replacementSent', { hash: `${sent.hash.slice(0, 10)}…` }));
      void track(next);
      void refreshBalances();
    } catch (e) {
      if (e instanceof FeeExceedsApprovalError) {
        setError(t('withdraw.errFeeChanged'));
        return;
      }
      setError(describeSendError(e));
    } finally {
      setReplacing('');
    }
  };

  /**
   * A stale/legacy row with no recorded nonce (or sent by another key) cannot
   * be replaced safely. Dismissing stops it from blocking sends; it never
   * broadcasts anything. The row stays pending so a receipt can still resolve
   * and announce it (the old code wrote `dropped`, losing that outcome).
   */
  const dismissPending = (row: WithdrawalRecord) => {
    // Only this wallet's own transaction may be dismissed: another signing
    // account's row is not ours to unblock (its key may still send it).
    if (withdrawalChainId(row) !== chain.chainId) return;
    if (row.from && account && !sameAddress(row.from, account)) return;
    setHistory(updateWithdrawalRecord(row.hash, { dismissed: true }));
    setNotice(t('eth.dismissed'));
  };

  const confirmSaveAddress = () => {
    try {
      setSaved(saveAddress(to.trim(), saveLabel));
      setSaveOpen(false);
      setSaveLabel('');
      setNotice(t('withdraw.addressSaved'));
    } catch {
      setError(t('eth.errAddress'));
    }
  };

  const submit = async () => {
    if (!asset || !privateKey || sending) return;
    let raw: bigint;
    try {
      raw = parseUnits(amount, asset.decimals);
    } catch {
      setError(t('eth.errAmount'));
      return;
    }
    if (raw <= 0n) {
      setError(t('eth.errAmount'));
      return;
    }
    let recipient: string;
    try {
      recipient = requireAddress(toTrimmed);
    } catch {
      setError(t('eth.errAddress'));
      return;
    }
    if (addressError) {
      setError(addressError);
      return;
    }
    if (wouldFail) {
      setError(t('withdraw.errWouldFail', { reason: wouldFail }));
      return;
    }
    if (pendingRows.length > 0) {
      setError(t('withdraw.errPending', { symbol: asset.symbol }));
      return;
    }
    const balance = balanceOf(asset);
    if (balance === null) {
      setError(t('eth.balanceUnavailable'));
      return;
    }
    if (raw > balance) {
      setError(t('eth.errInsufficient'));
      return;
    }
    // The fee is paid in the native coin on top of the amount (native) or
    // alongside the token transfer. Without a fresh estimate there is no fee to
    // approve, so the send would not be bound to anything the user saw.
    if (!prepared) {
      setError(t('eth.feeUnknown'));
      return;
    }
    const nativeNeeded = asset.token ? prepared.maxFeeWei : raw + prepared.maxFeeWei;
    // A known native balance is checked here; an unknown one is re-checked by
    // the send itself, never turned into a false "insufficient".
    if (nativeBalance !== null && nativeNeeded > nativeBalance) {
      setError(asset.token
        ? t('withdraw.errGas', { symbol: chain.nativeSymbol })
        : t('eth.errInsufficient'));
      return;
    }
    const ok = await confirmTx({
      title: t('eth.confirmTitle'),
      // The WebAuthn/device-unlock path does not render the subtitle's layout
      // hints, so the full checksummed address is included as plain text (the
      // list view may shorten it; approval must not).
      subtitle: `${t('withdraw.confirmSubtitle', {
        amount: formatUnits(raw, asset.decimals, locale),
        symbol: asset.symbol,
        to: recipient,
        network: chain.name,
        fee: formatUnits(prepared.maxFeeWei, 18, locale),
        native: chain.nativeSymbol,
      })}\n${t('withdraw.contains', {
        amount: formatUnits(raw, asset.decimals, locale),
        symbol: asset.symbol,
      })}`,
    });
    if (!ok) return;
    setSending(true);
    setError('');
    try {
      const req = {
        privateKeyHex: privateKey,
        to: toTrimmed,
        amount: raw,
        chain,
        preset,
        // Bind the send to the fee the user just approved.
        maxFeeWei: prepared.maxFeeWei,
      };
      const sent = asset.token
        ? await sendTokenTransfer({ ...req, token: asset.token })
        : await sendNativeTransfer(req);
      const txTo = asset.token ? asset.token.address : recipient;
      const row: WithdrawalRecord = {
        hash: sent.hash,
        symbol: asset.symbol,
        amount: formatUnits(raw, asset.decimals, locale),
        to: recipient,
        network: chain.name,
        at: Date.now(),
        status: 'pending',
        chainId: chain.chainId,
        from: sent.from,
        nonce: sent.nonce.toString(),
        gasLimit: sent.gasLimit.toString(),
        maxFeePerGas: sent.maxFeePerGas.toString(),
        maxPriorityFeePerGas: sent.maxPriorityFeePerGas.toString(),
        txTo,
        value: asset.token ? '0' : raw.toString(),
        data: asset.token ? prepared.data : '0x',
        kind: 'transfer',
      };
      setHistory(recordWithdrawal(row));
      setNotice(t('eth.sentNotice', { hash: `${sent.hash.slice(0, 10)}…` }));
      setAmount('');
      setTo('');
      void track(row);
      void refreshBalances();
    } catch (e) {
      if (e instanceof FeeExceedsApprovalError) {
        // Rejected before broadcast: refresh the estimate so the next review
        // shows the higher fee the user must approve.
        setError(t('withdraw.errFeeChanged'));
        setFeeTick((n) => n + 1);
        return;
      }
      if (e instanceof TransferWouldFailError) {
        setWouldFail(e.reason);
        setError(t('withdraw.errWouldFail', { reason: e.reason }));
        return;
      }
      setError(describeSendError(e));
    } finally {
      setSending(false);
    }
  };

  if (!isUnlocked) {
    return (
      <View style={s.container} testID="withdraw-screen">
        <Header title={t('withdraw.title')} onBack={() => router.back()} />
        <WalletUnlock />
      </View>
    );
  }

  if (!isEc) {
    return (
      <View style={s.container} testID="withdraw-screen">
        <Header title={t('withdraw.title')} onBack={() => router.back()} />
        <View style={s.content}>
          <View style={s.card} testID="withdraw-ec-gate">
            <Text style={s.cardTitle}>{t('eth.ecRequiredTitle')}</Text>
            <Text style={s.meta}>{t('eth.ecRequired')}</Text>
            <TouchableOpacity style={s.btn} onPress={() => router.push('/home/keys')} accessibilityRole="button">
              <Text style={s.btnText}>{t('eth.ecRequiredAction')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={s.container} testID="withdraw-screen">
      <Header
        title={step === 'asset' ? t('withdraw.title') : step === 'network' ? t('deposit.selectNetwork') : t('eth.withdrawTitle', { symbol: asset?.symbol ?? '' })}
        onBack={() => {
          if (step === 'form') setStep('network');
          else if (step === 'network') setStep('asset');
          else router.back();
        }}
      />
      <ScrollView contentContainerStyle={s.content}>
        <View style={s.tabs} testID="withdraw-tabs">
          <TouchableOpacity
            style={s.tab}
            onPress={() => router.push('/deposit' as RouteTarget)}
            accessibilityRole="button"
            testID="withdraw-tab-deposit"
          >
            <Text style={s.tabText}>{t('deposit.tabDeposit')}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.tab, s.tabOn]} accessibilityRole="button">
            <Text style={[s.tabText, s.tabTextOn]}>{t('deposit.tabWithdraw')}</Text>
          </TouchableOpacity>
        </View>

        {error ? <Text style={s.error} testID="withdraw-error">{error}</Text> : null}
        {notice ? <Text style={s.notice} testID="withdraw-notice">{notice}</Text> : null}

        {step === 'asset' ? (
          <View style={s.card}>
            <Text style={s.cardTitle}>{t('deposit.selectCoin')}</Text>
            {loading ? <ActivityIndicator style={{ padding: 16 }} /> : null}
            {assets.map((a) => (
              <TouchableOpacity
                key={a.key}
                style={s.row}
                onPress={() => { setAsset(a); setStep('network'); }}
                accessibilityRole="button"
                testID={`withdraw-asset-${a.symbol}`}
              >
                <AssetBadge symbol={a.symbol} />
                <View style={{ flex: 1 }}>
                  <Text style={s.rowTitle}>{a.symbol}</Text>
                  <Text style={s.meta}>
                    {balanceOf(a) === null
                      ? `— ${t('eth.balanceUnavailable')}`
                      : formatUnits(balanceOf(a)!, a.decimals, locale)}
                  </Text>
                </View>
                <Text style={s.chevron}>›</Text>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}

        {step === 'network' ? (
          <View style={s.card}>
            <Text style={s.cardTitle}>{t('deposit.selectNetwork')}</Text>
            <TouchableOpacity
              style={s.row}
              onPress={() => setStep('form')}
              accessibilityRole="button"
              testID="withdraw-network-ethereum"
            >
              <View style={{ flex: 1 }}>
                <Text style={s.rowTitle}>{chain.name}{asset?.token ? ' (ERC-20)' : ''}</Text>
                <Text style={s.meta}>{t('withdraw.networkHint', { chain: chain.name })}</Text>
                <Text style={s.meta}>{t('withdraw.feeIn', { symbol: chain.nativeSymbol })}</Text>
              </View>
              <Text style={s.chevron}>›</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {step === 'form' && asset ? (
          <>
            <View style={s.card} testID="withdraw-form">
              <Text style={s.cardTitle}>{t('eth.withdrawTitle', { symbol: asset.symbol })}</Text>

              <Text style={s.label}>{t('eth.recipient')}</Text>
              <View style={s.inputRow}>
                <TextInput
                  style={[s.input, s.inputFlex]}
                  value={to}
                  onChangeText={setTo}
                  placeholder={t('eth.recipientPh')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="withdraw-to"
                />
                <TouchableOpacity onPress={() => void paste()} style={s.inputAction} accessibilityRole="button" testID="withdraw-paste">
                  <Text style={s.inputActionText}>{t('withdraw.paste')}</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setQrOpen(true)} style={s.inputAction} accessibilityRole="button" testID="withdraw-scan">
                  <Text style={s.inputActionText}>{t('withdraw.scan')}</Text>
                </TouchableOpacity>
              </View>
              {addressError ? <Text style={s.fieldError} testID="withdraw-address-error">{addressError}</Text> : null}
              {checksummedTo && !addressError ? (
                <Text style={s.fullAddress} selectable testID="withdraw-recipient-full">
                  {t('withdraw.sendingTo')}: {checksummedTo}
                </Text>
              ) : null}
              {firstTimeRecipient ? (
                <Text style={s.warn} testID="withdraw-first-time-warning">
                  {t('withdraw.firstTimeWarning')}
                </Text>
              ) : null}

              {saved.length > 0 ? (
                <View testID="withdraw-saved-addresses">
                  <Text style={s.label}>{t('withdraw.savedAddresses')}</Text>
                  <View style={s.row}>
                    {saved.map((entry) => (
                      <View key={entry.address} style={s.savedChip}>
                        <TouchableOpacity
                          onPress={() => setTo(entry.address)}
                          accessibilityRole="button"
                          testID={`withdraw-use-saved-${entry.address.slice(2, 8)}`}
                        >
                          <Text style={s.chipText}>{entry.label || shortAddress(entry.address)}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => setSaved(deleteAddress(entry.address))}
                          accessibilityRole="button"
                          testID={`withdraw-remove-saved-${entry.address.slice(2, 8)}`}
                        >
                          <Text style={s.savedRemove}>×</Text>
                        </TouchableOpacity>
                      </View>
                    ))}
                  </View>
                </View>
              ) : null}

              {isAddress(to) && !saved.some((a) => a.address.toLowerCase() === to.trim().toLowerCase()) ? (
                <TouchableOpacity
                  style={s.chip}
                  onPress={() => setSaveOpen(true)}
                  accessibilityRole="button"
                  testID="withdraw-save-address"
                >
                  <Text style={s.chipText}>{t('withdraw.saveAddress')}</Text>
                </TouchableOpacity>
              ) : null}
              {saveOpen ? (
                <View style={s.row}>
                  <TextInput
                    style={[s.input, s.inputFlex]}
                    value={saveLabel}
                    onChangeText={setSaveLabel}
                    placeholder={t('withdraw.labelPh')}
                    testID="withdraw-save-label"
                  />
                  <TouchableOpacity
                    style={s.chip}
                    onPress={confirmSaveAddress}
                    accessibilityRole="button"
                    testID="withdraw-save-confirm"
                  >
                    <Text style={s.chipText}>{t('withdraw.save')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={s.chip}
                    onPress={() => { setSaveOpen(false); setSaveLabel(''); }}
                    accessibilityRole="button"
                  >
                    <Text style={s.chipText}>{t('eth.cancel')}</Text>
                  </TouchableOpacity>
                </View>
              ) : null}

              <Text style={s.label}>{t('withdraw.network')}</Text>
              <TouchableOpacity style={s.input} onPress={() => setStep('network')} accessibilityRole="button">
                <Text style={s.inputText}>{chain.name}{asset.token ? ' (ERC-20)' : ''}</Text>
              </TouchableOpacity>

              <Text style={s.label}>{t('eth.amount')}</Text>
              <View style={s.inputRow}>
                <TextInput
                  style={[s.input, s.inputFlex]}
                  value={amount}
                  onChangeText={setAmount}
                  placeholder="0.0"
                  keyboardType="decimal-pad"
                  testID="withdraw-amount"
                />
                <TouchableOpacity
                  onPress={() => void setMax()}
                  style={s.inputAction}
                  disabled={balanceOf(asset) === null}
                  accessibilityRole="button"
                  testID="withdraw-max"
                >
                  <Text style={[s.inputActionText, balanceOf(asset) === null && s.disabledText]}>
                    {t('withdraw.max')}
                  </Text>
                </TouchableOpacity>
              </View>
              <View style={s.balanceRow}>
                <Text style={s.meta} testID="withdraw-available">
                  {balanceOf(asset) === null
                    ? `— ${t('eth.balanceUnavailable')}`
                    : t('eth.available', {
                      amount: formatUnits(balanceOf(asset)!, asset.decimals, locale),
                      symbol: asset.symbol,
                    })}
                </Text>
                {balanceOf(asset) === null ? (
                  <TouchableOpacity onPress={() => void refreshBalances()} accessibilityRole="button" testID="withdraw-balance-retry">
                    <Text style={s.link}>{t('withdraw.retry')}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              <Text style={s.label}>{t('eth.gasPreset')}</Text>
              <View style={s.row} testID="withdraw-gas-presets">
                {(['slow', 'standard', 'fast'] as GasPreset[]).map((p) => (
                  <TouchableOpacity
                    key={p}
                    onPress={() => setPreset(p)}
                    style={[s.chip, preset === p && s.chipOn]}
                    accessibilityRole="button"
                    testID={`withdraw-gas-${p}`}
                  >
                    <Text style={[s.chipText, preset === p && s.chipTextOn]}>{t(`eth.gas_${p}`)}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <Text style={s.meta} testID="withdraw-fee">
                {preparing
                  ? t('eth.estimating')
                  : prepared
                    ? asset.token
                      ? t('eth.feeLine', {
                        fee: formatUnits(prepared.maxFeeWei, 18, locale),
                        gas: prepared.gasLimit.toString(),
                      })
                      : t('withdraw.totalDebit', {
                        total: formatUnits(prepared.amount + prepared.maxFeeWei, 18, locale),
                        symbol: asset.symbol,
                      })
                    : t('eth.feeUnknown')}
              </Text>
              {prepared && !prepared.gasEstimated ? (
                <Text style={s.warn} testID="withdraw-fee-unconfirmed">
                  {t('eth.feeUnconfirmed')}
                </Text>
              ) : null}
              {asset.token && prepared ? (
                <Text style={s.meta}>{t('withdraw.feePaidIn', { symbol: chain.nativeSymbol })}</Text>
              ) : null}
              {wouldFail ? (
                // Named `withdraw-error` on purpose: this is the visible error
                // for the blocked send, and no banner is present at this point.
                <Text style={s.error} testID="withdraw-error">
                  {t('withdraw.errWouldFail', { reason: wouldFail })}
                </Text>
              ) : null}
              {pendingRows.length > 0 ? (
                <Text style={s.warn} testID="withdraw-pending-block">
                  {t('withdraw.errPending', { symbol: asset.symbol })}
                </Text>
              ) : null}
              {prepared ? (
                <View style={s.receiveRow} testID="withdraw-receive">
                  <Text style={s.label}>{t('withdraw.receiveAmount')}</Text>
                  <Text style={s.receiveValue}>{formatUnits(prepared.amount, asset.decimals, locale)} {asset.symbol}</Text>
                </View>
              ) : null}

              <TouchableOpacity
                style={[s.btn, (sending || !!wouldFail || pendingRows.length > 0) && s.btnDisabled]}
                onPress={() => void submit()}
                disabled={sending || !!wouldFail || pendingRows.length > 0}
                accessibilityRole="button"
                testID="withdraw-submit"
              >
                <Text style={s.btnText}>{sending ? t('eth.sending') : t('eth.withdraw')}</Text>
              </TouchableOpacity>
            </View>

            <View style={s.card} testID="withdraw-history">
              <View style={s.rowBetween}>
                <Text style={s.cardTitle}>{t('eth.activity')}</Text>
                {canClearHistory ? (
                  <TouchableOpacity
                    onPress={() => {
                      setHistory(clearSettledWithdrawals(chain.chainId, account));
                      setNotice(t('withdraw.cleared'));
                    }}
                    accessibilityRole="button"
                    testID="withdraw-clear-history"
                  >
                    <Text style={s.link}>{t('withdraw.clearHistory')}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
              {history.length === 0 ? (
                <Text style={s.meta}>{t('eth.emptyActivity')}</Text>
              ) : (
                history.map((a) => (
                  <View key={a.hash} style={s.historyRow} testID="withdraw-history-row">
                    <Text style={s.rowTitle}>
                      {a.kind === 'cancel'
                        ? t('withdraw.cancelTx')
                        : a.kind === 'deposit'
                          ? `${t('withdraw.depositPayment')} · ${a.amount} ${a.symbol}`
                          : `${a.amount} ${a.symbol}`} → {shortAddress(a.to)}
                    </Text>
                    <Text style={s.meta}>
                      {t(`eth.state_${withdrawalStateKey(
                        a,
                        history.find((item) => item.hash === a.replacedBy)
                      )}`)} · {a.network}
                    </Text>
                    {/* The row may belong to another network (history is global);
                        its link must open that network's explorer. */}
                    <Text
                      style={s.hash}
                      onPress={() => void Linking.openURL(
                        ethExplorerTx(findEthChainById(withdrawalChainId(a)), a.hash)
                      )}
                    >
                      {t('deposit.txid')}: {shortAddress(a.hash)}
                    </Text>
                    {canReplace(a, account) && !a.replacedBy && withdrawalChainId(a) === chain.chainId ? (
                      <View style={s.row} testID="withdraw-pending-actions">
                        <TouchableOpacity
                          style={s.chip}
                          onPress={() => void replacePending(a, 'speedup')}
                          disabled={!!replacing}
                          accessibilityRole="button"
                          testID="withdraw-speed-up"
                        >
                          <Text style={s.chipText}>{t('withdraw.speedUp')}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={s.chip}
                          onPress={() => void replacePending(a, 'cancel')}
                          disabled={!!replacing}
                          accessibilityRole="button"
                          testID="withdraw-cancel-tx"
                        >
                          <Text style={s.chipText}>{t('withdraw.cancelTx')}</Text>
                        </TouchableOpacity>
                      </View>
                    ) : null}
                    {a.status === 'pending' &&
                    !a.dismissed &&
                    withdrawalChainId(a) === chain.chainId &&
                    (!a.from || sameAddress(a.from, account)) &&
                    !a.replacedBy &&
                    !canReplace(a, account) ? (
                      <View style={s.row} testID="withdraw-pending-actions">
                        <TouchableOpacity
                          style={s.chip}
                          onPress={() => dismissPending(a)}
                          accessibilityRole="button"
                          testID="withdraw-dismiss"
                        >
                          <Text style={s.chipText}>{t('eth.dismiss')}</Text>
                        </TouchableOpacity>
                      </View>
                    ) : null}
                  </View>
                ))
              )}
            </View>
          </>
        ) : null}
      </ScrollView>
      {qrOpen ? (
        <QrScannerModal visible onClose={() => setQrOpen(false)} onScanned={applyScan} />
      ) : null}
    </View>
  );
}

function AssetBadge({ symbol }: { symbol: string }) {
  const colors: Record<string, string> = { USDT: '#26A17B', USDC: '#2775CA', ETH: '#627EEA' };
  return (
    <View style={[s.badge, { backgroundColor: colors[symbol] ?? '#6B7280' }]}>
      <Text style={s.badgeText}>{(symbol === 'USDT' ? '₮' : symbol.slice(0, 2)).slice(0, 2)}</Text>
    </View>
  );
}

function Header({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <View style={s.header}>
      <TouchableOpacity onPress={onBack} style={s.backBtn} accessibilityRole="button">
        <Text style={s.backText}>←</Text>
      </TouchableOpacity>
      <Text style={s.pageTitle}>{title}</Text>
    </View>
  );
}

const s = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.groupped.background },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 14 },
  backBtn: { padding: 4 },
  backText: { fontSize: 22, color: theme.colors.text.link, fontWeight: '700' },
  pageTitle: { fontSize: 20, fontWeight: '700', color: theme.colors.text.primary },
  content: { padding: 16, paddingTop: 4 },
  tabs: { flexDirection: 'row', borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, overflow: 'hidden', marginBottom: 12 },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 10 },
  tabOn: { backgroundColor: theme.colors.primary },
  tabText: { fontSize: 14, fontWeight: '700', color: theme.colors.text.primary },
  tabTextOn: { color: '#FFFFFF' },
  card: { backgroundColor: theme.colors.groupped.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 12 },
  cardTitle: { fontSize: 13, fontWeight: '700', color: theme.colors.text.secondary, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, flexWrap: 'wrap' },
  rowTitle: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary },
  meta: { fontSize: 12, color: theme.colors.text.secondary, marginTop: 4 },
  label: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary, marginTop: 10, marginBottom: 4 },
  error: { fontSize: 13, color: '#E5484D', marginBottom: 8 },
  notice: { fontSize: 13, color: '#1F9D55', marginBottom: 8 },
  chevron: { fontSize: 20, color: theme.colors.text.secondary, paddingHorizontal: 6 },
  btn: { marginTop: 12, backgroundColor: theme.colors.primary, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 14, alignItems: 'center' },
  btnDisabled: { opacity: 0.6 },
  btnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  input: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.groupped.background, color: theme.colors.text.primary, padding: 10, fontSize: 13 },
  chip: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 10 },
  chipOn: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  chipText: { fontSize: 12, fontWeight: '600', color: theme.colors.text.primary },
  chipTextOn: { color: '#FFFFFF' },
  badge: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  historyRow: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: theme.colors.border },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  link: { fontSize: 12, fontWeight: '600', color: theme.colors.text.link },
  savedChip: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 999, paddingVertical: 4, paddingLeft: 10, paddingRight: 6 },
  savedRemove: { fontSize: 14, fontWeight: '700', color: theme.colors.text.secondary, paddingHorizontal: 2 },
  hash: { fontFamily: MONO_FONT, fontSize: 11, color: theme.colors.text.link, marginTop: 2 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  inputFlex: { flex: 1 },
  inputText: { fontSize: 13, color: theme.colors.text.primary },
  inputAction: { paddingHorizontal: 10, paddingVertical: 10 },
  inputActionText: { fontSize: 13, fontWeight: '700', color: theme.colors.text.link },
  fieldError: { fontSize: 12, color: '#E5484D', marginTop: 4 },
  warn: { fontSize: 12, color: '#B45309', marginTop: 8 },
  fullAddress: { fontFamily: MONO_FONT, fontSize: 11, color: theme.colors.text.primary, marginTop: 6 },
  balanceRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  disabledText: { opacity: 0.4 },
  receiveRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 10 },
  receiveValue: { fontSize: 16, fontWeight: '700', color: theme.colors.text.primary },
}));
