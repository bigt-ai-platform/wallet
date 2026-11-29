import * as React from 'react';
import {
  ActivityIndicator, Linking, ScrollView, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native-unistyles';
import * as Clipboard from 'expo-clipboard';
import { useWallet } from '@/state/wallet';
import { bigtAiKey, ethereumKey, signingKeys } from '@/lib/walletKeys';
import { useTransactionConfirm } from '@/components/TransactionConfirm';
import { httpService } from '@/services/http';
import { payOnLayer1 } from '@/services/transaction';
import {
  accountFromPrivateKey, FeeExceedsApprovalError, getErc20Balance,
  prepareTokenTransfer, sendTokenTransfer, type PreparedTransfer,
} from '@/services/eth';
import {
  buildRedeemIntent, l1AccountFromEcKey, newNonce, RedeemPendingError,
  signRedeemIntent, submitRedeemIntent,
} from '@/services/redeemIntent';
import {
  clearPendingRedemptionFunding, loadPendingRedemptionFundings,
  matchingPendingRedemptionFunding, savePendingRedemptionFunding,
  type PendingRedemptionFunding,
} from '@/services/redeemFunding';
import { getBridgeSettings, type BridgeDeposit } from '@/services/ethBridge';
import {
  getBigBridgeAsset, getBigBridgeDeposits, getBigBridgeStatus,
  getUnwrapDepositAddress, type BigBridgeStatus,
} from '@/services/bigBridge';
import {
  bridgeActionBlocker, bridgeAmountError, bridgeDisplayAmount, bridgeStatusGate,
  checkUnwrapReadiness, checkWrapReadiness, wrapMemo,
  type BigBridgeAsset, type BridgeDirection, type BridgeStatusGate,
  type UnwrapReadinessReason, type WrapReadinessReason,
} from '@/lib/bigBridge';
import { getEthChain } from '@/services/ethRpc';
import { IS_DEV } from '@/constants/app';
import { formatUnits, parseUnits } from '@/lib/eth/units';
import { requireAddress } from '@/lib/eth/address';
import { ethExplorerTx } from '@/lib/eth/chains';
import { notifySystemMessage } from '@/services/systemMessages';
import { MONO_FONT } from '@/constants/fonts';

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

type Notice = { kind: 'ok' | 'error' | 'info'; text: string } | null;

/**
 * BIG on Ethereum, both directions.
 *
 * Wrap: pay native BIG on L1 to the issuer's custody address with the exact
 * memo, then submit a signed intent naming the Ethereum recipient.
 * Unwrap: send BIG.eth to this account's per-user issuer address; the issuer
 * pays native BIG on L1 after Ethereum finality.
 *
 * Every address and limit comes from the issuer's `/assets` response. When it
 * is unreachable or malformed, both actions are disabled.
 */
export default function BigBridgeScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const confirmTx = useTransactionConfirm();
  const { isUnlocked, publicInfo, getUnlockedWallet } = useWallet();
  const wallet = getUnlockedWallet();

  const l1Chain = React.useMemo(
    () => httpService.getL1Chains().find((c) => c.chainId === 'ordermatch')
      ?? httpService.getL1Chains()[0],
    []
  );

  const [direction, setDirection] = React.useState<BridgeDirection>('wrap');
  const [asset, setAsset] = React.useState<BigBridgeAsset | null>(null);
  const [status, setStatus] = React.useState<BigBridgeStatus | null>(null);
  const [amount, setAmount] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [notice, setNotice] = React.useState<Notice>(null);
  const [history, setHistory] = React.useState<BridgeDeposit[]>([]);
  const [depositAddress, setDepositAddress] = React.useState('');
  const [l1Balance, setL1Balance] = React.useState<bigint | null>(null);
  const [ethBalance, setEthBalance] = React.useState<bigint | null>(null);
  const [prepared, setPrepared] = React.useState<PreparedTransfer | null>(null);
  const [pendingFunding, setPendingFunding] = React.useState<PendingRedemptionFunding[]>([]);

  const destination = React.useMemo(() => {
    const key = wallet ? ethereumKey(wallet) : null;
    if (!key) return '';
    try {
      return accountFromPrivateKey(key.privateKey);
    } catch {
      return '';
    }
  }, [wallet]);

  // Unwrap pays native BIG to the EC key's base58 L1 address: the issuer
  // verifies that payout by pubkey hash, which a PQ address envelope cannot
  // expose. It is the same key the wallet uses for Ethereum.
  const redeemNetwork = IS_DEV || httpService.getUseTestnet() ? 'Test' : 'Mainnet';
  const unwrapAccount = React.useMemo(() => {
    const key = wallet ? ethereumKey(wallet) : null;
    if (!key) return '';
    try {
      return l1AccountFromEcKey(key, redeemNetwork);
    } catch {
      return '';
    }
  }, [wallet, redeemNetwork]);

  const raw = React.useMemo(() => {
    try {
      return amount.trim() ? parseUnits(amount, 6) : null;
    } catch {
      return null;
    }
  }, [amount]);

  const ethChain = getEthChain();
  const historySeen = React.useRef<Map<string, string> | null>(null);

  const historyAccounts = React.useMemo(
    () => [...new Set([publicInfo?.address, unwrapAccount].filter((v): v is string => !!v))],
    [publicInfo?.address, unwrapAccount],
  );

  /** Merge both accounts: a wrap is stored under the primary (PQ) account, an unwrap under the EC account. */
  const fetchHistory = React.useCallback(async (): Promise<BridgeDeposit[]> => {
    const pages = await Promise.all(
      historyAccounts.map((account) => getBigBridgeDeposits(account).catch(() => [])),
    );
    const merged = new Map<string, BridgeDeposit>();
    for (const row of pages.flat()) merged.set(`${row.kind ?? 'deposit'}:${row.hash}`, row);
    return [...merged.values()].sort((a, b) => (b.creditedAt ?? '').localeCompare(a.creditedAt ?? ''));
  }, [historyAccounts]);

  const announceHistory = React.useCallback((rows: BridgeDeposit[]) => {
    const next = new Map(rows.map((row) => [`${row.kind ?? 'deposit'}:${row.hash}`, row.status] as const));
    const seen = historySeen.current;
    historySeen.current = next;
    if (!seen) return; // first load is a baseline, not new activity
    for (const row of rows) {
      const key = `${row.kind ?? 'deposit'}:${row.hash}`;
      if (seen.get(key) === row.status) continue;
      if (row.status !== 'credited' && row.status !== 'failed') continue;
      const kind = row.kind === 'wrap' ? 'wrap' : row.kind === 'unwrap' ? 'unwrap' : 'deposit';
      notifySystemMessage({
        tone: row.status === 'failed' ? 'error' : 'success',
        title: t(kind === 'wrap' ? 'system.bigBridgeWrapTitle' : 'system.bigBridgeUnwrapTitle'),
        body: t(kind === 'wrap' ? 'system.bigBridgeWrapBody' : 'system.bigBridgeUnwrapBody', {
          amount: row.amount,
          hash: (row.payoutHash ?? row.hash).slice(0, 12),
        }),
      });
    }
  }, [t]);

  const load = React.useCallback(async (silent = false) => {
    if (!publicInfo?.address) return;
    if (!silent) setLoading(true);
    try {
      const next = await getBigBridgeAsset();
      setAsset(next);
      if (next) {
        const [nextStatus, rows] = await Promise.all([
          getBigBridgeStatus(next.assetId).catch(() => null),
          fetchHistory(),
        ]);
        setStatus(nextStatus);
        setHistory(rows);
        announceHistory(rows);
        if (direction === 'unwrap' && unwrapAccount && nextStatus?.bridge.unwrapReady
          && !nextStatus.paused && nextStatus.invariant.ok) {
          const target = await getUnwrapDepositAddress(unwrapAccount).catch(() => null);
          setDepositAddress(target?.address ?? '');
        } else {
          // Never show an address while the direction is unready or paused: it
          // would invite an ERC-20 transfer the worker cannot settle.
          setDepositAddress('');
        }
      }
    } catch (error) {
      if (!silent) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
        setAsset(null);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [publicInfo?.address, direction, unwrapAccount, fetchHistory, announceHistory]);

  React.useEffect(() => { void load(); }, [load]);

  // Poll silently so the counterparty's mint/payout appears without a manual
  // reload; the announcement effect above raises the system notice.
  React.useEffect(() => {
    const timer = setInterval(() => { void load(true); }, 15_000);
    return () => clearInterval(timer);
  }, [load]);
  React.useEffect(() => {
    setPendingFunding(
      publicInfo?.address
        ? loadPendingRedemptionFundings().filter((row) => (
          row.account === publicInfo.address && row.assetId.toLowerCase() === 'big'
        ))
        : []
    );
  }, [publicInfo?.address, notice]);

  // Balances are display-only guardrails; the chain still checks at send time.
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!asset || !publicInfo?.address) return;
      try {
        if (direction === 'wrap' && wallet && l1Chain) {
          const res = await httpService.getBalancesForKeysOn(l1Chain.url, signingKeys(wallet));
          if (cancelled) return;
          const row = (res.data ?? []).find((item) => item.tokenid?.toLowerCase() === 'bc');
          setL1Balance(row ? BigInt(row.raw ?? 0) : null);
        } else if (direction === 'unwrap' && destination) {
          const value = await getErc20Balance(asset.evmToken, destination);
          if (!cancelled) setEthBalance(value);
        }
      } catch {
        if (!cancelled) {
          setL1Balance(null);
          setEthBalance(null);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [asset, direction, wallet, l1Chain, destination, publicInfo?.address]);

  // Recompute the fee preview whenever the destination/amount changes.
  React.useEffect(() => {
    let cancelled = false;
    setPrepared(null);
    const key = wallet ? ethereumKey(wallet) : null;
    if (direction !== 'unwrap' || !asset || !key || !raw || raw <= 0n || !depositAddress) return;
    (async () => {
      try {
        const next = await prepareTokenTransfer({
          privateKeyHex: key.privateKey,
          to: depositAddress,
          amount: raw,
          token: { address: asset.evmToken, symbol: 'BIG', name: 'Bigt-Ai', decimals: 6 },
          chain: getEthChain(),
        });
        if (!cancelled) setPrepared(next);
      } catch {
        if (!cancelled) setPrepared(null);
      }
    })();
    return () => { cancelled = true; };
  }, [direction, asset, wallet, raw, depositAddress]);

  const blocker = asset ? bridgeActionBlocker(asset, direction, ethChain.chainId) : 'unavailable';
  const amountError = asset ? bridgeAmountError(raw, asset, direction) : 'invalid';
  const statusGate = React.useMemo<BridgeStatusGate>(() => {
    if (!status) return 'unverified';
    let headroom: bigint | null = null;
    if (status.wrapHeadroomRaw !== null) {
      try {
        headroom = BigInt(status.wrapHeadroomRaw);
      } catch {
        return 'unknown';
      }
    }
    return bridgeStatusGate({
      ok: status.invariant.ok,
      ...(status.probeError ? { probeError: status.probeError } : {}),
      direction,
      amountRaw: raw,
      wrapHeadroomRaw: headroom,
    });
  }, [status, direction, raw]);

  /** Human text for a re-check that failed between load and send. */
  const wrapReadinessMessage = React.useCallback((reason: WrapReadinessReason): string => {
    if (reason === 'paused') return t('bigBridge.paused');
    if (reason === 'unavailable') return t('bigBridge.notReady');
    return t('bigBridge.errChanged');
  }, [t]);

  /** Human text for a re-check that failed between load and send. */
  const unwrapReadinessMessage = React.useCallback((reason: UnwrapReadinessReason): string => {
    if (reason === 'paused') return t('bigBridge.paused');
    if (reason === 'unavailable') return t('bigBridge.notReady');
    if (reason === 'wrong-network') return t('bigBridge.wrongNetwork', { chain: ethChain.name });
    if (reason === 'amount') return t('bigBridge.errChanged');
    return t('bigBridge.errChanged');
  }, [t, ethChain.name]);

  /** Human text for a live status gate (an unverifiable or capacity-blocked send). */
  const statusGateMessage = React.useCallback((gate: BridgeStatusGate): string => (
    gate === 'cap' ? t('bigBridge.errCap') : t('bigBridge.statusGate')
  ), [t]);

  /**
   * Live reconciliation gate. Both sends are irreversible, so a probe failure,
   * a broken invariant or unknown mint headroom must stop the action — the
   * issuer would otherwise reject after the user's funds moved.
   */
  const statusGateFor = React.useCallback((
    candidate: BigBridgeStatus | null,
    dir: BridgeDirection,
    amountRaw: bigint,
  ): BridgeStatusGate => {
    if (!candidate) return 'unverified';
    let headroom: bigint | null = null;
    if (candidate.wrapHeadroomRaw !== null) {
      try {
        headroom = BigInt(candidate.wrapHeadroomRaw);
      } catch {
        return 'unknown';
      }
    }
    return bridgeStatusGate({
      ok: candidate.invariant.ok,
      ...(candidate.probeError ? { probeError: candidate.probeError } : {}),
      direction: dir,
      amountRaw,
      wrapHeadroomRaw: headroom,
    });
  }, []);

  const readStatus = React.useCallback(async (assetId: string): Promise<BigBridgeStatus | null> => {
    try {
      return await getBigBridgeStatus(assetId);
    } catch {
      setNotice({ kind: 'error', text: t('bigBridge.statusGate') });
      return null;
    }
  }, [t]);

  async function doWrap() {
    if (!asset || !wallet || !publicInfo?.address) return;
    if (!isUnlocked) {
      setNotice({ kind: 'error', text: t('bigBridge.err_unlock') });
      return;
    }
    const key = bigtAiKey(wallet);
    if (!key) {
      setNotice({ kind: 'error', text: t('bigBridge.err_l1') });
      return;
    }
    if (!l1Chain) {
      setNotice({ kind: 'error', text: t('bigBridge.err_noL1') });
      return;
    }
    if (amountError || raw === null) {
      setNotice({ kind: 'error', text: t(`bigBridge.err_${amountError ?? 'invalid'}`) });
      return;
    }
    let to: string;
    try {
      to = requireAddress(destination);
    } catch {
      setNotice({ kind: 'error', text: t('bigBridge.errAddress') });
      return;
    }
    const amountRaw = raw.toString();
    const memo = wrapMemo(asset.assetId, amountRaw, publicInfo.address);
    const saved = matchingPendingRedemptionFunding(publicInfo.address, asset.assetId, amountRaw, redeemNetwork);

    // A failed/unreadable probe or a full mint cap is not a warning: the L1
    // payment cannot be reversed and admission would reject it afterwards.
    const initialStatus = await readStatus(asset.assetId);
    const initialGate = statusGateFor(initialStatus, 'wrap', raw);
    if (initialGate) {
      setNotice({ kind: 'error', text: statusGateMessage(initialGate) });
      void load();
      return;
    }

    // The page may have been open since before the issuer paused, rotated the
    // custody address or changed its limits. The L1 payment is irreversible and
    // a refused intent is only manually reconcilable, so re-read `/assets`
    // before funding and again after the approval sheet closes. A resumed
    // payment is deliberately not re-checked: those tokens are already gone.
    let custodyAddress = asset.l1CustodyAddress;
    if (!saved) {
      let fresh: BigBridgeAsset | null = null;
      try {
        fresh = await getBigBridgeAsset();
      } catch {
        setNotice({ kind: 'error', text: t('bigBridge.notReady') });
        return;
      }
      const ready = checkWrapReadiness({
        amountRaw: raw,
        expectedCustody: asset.l1CustodyAddress,
        fresh,
      });
      if (!ready.ok) {
        setNotice({ kind: 'error', text: wrapReadinessMessage(ready.reason) });
        void load();
        return;
      }
      // Re-check the live invariant right before asking for approval: a probe
      // failure or a full cap discovered after this point must not be papered
      // over by the sheet.
      const beforeStatus = await readStatus(asset.assetId);
      const beforeGate = statusGateFor(beforeStatus, 'wrap', raw);
      if (beforeGate) {
        setNotice({ kind: 'error', text: statusGateMessage(beforeGate) });
        void load();
        return;
      }
      custodyAddress = fresh!.l1CustodyAddress;
      setAsset(fresh);
      const approved = await confirmTx({
        title: t('bigBridge.wrapTitle'),
        subtitle: `${t('bigBridge.wrapConfirm', {
          amount: bridgeDisplayAmount(raw),
          address: custodyAddress,
          destination: to,
        })}\n${t('bigBridge.memoLine', { memo })}`,
      });
      if (!approved) return;
      // The sheet can stay open for a device unlock / WebAuthn prompt.
      let after: BigBridgeAsset | null = null;
      try {
        after = await getBigBridgeAsset();
      } catch {
        setNotice({ kind: 'error', text: t('bigBridge.notReady') });
        return;
      }
      const stillValid = checkWrapReadiness({
        amountRaw: raw,
        expectedCustody: custodyAddress,
        fresh: after,
      });
      if (!stillValid.ok) {
        setNotice({ kind: 'error', text: wrapReadinessMessage(stillValid.reason) });
        void load();
        return;
      }
      custodyAddress = after!.l1CustodyAddress;
      setAsset(after);
    }
    if (!custodyAddress) {
      setNotice({ kind: 'error', text: t('bigBridge.notReady') });
      return;
    }
    // The sheet can stay open for a device unlock / WebAuthn prompt, and a
    // resumed payment skips it entirely. Re-read the live status immediately
    // before broadcasting either way.
    const finalStatus = await readStatus(asset.assetId);
    const finalGate = statusGateFor(finalStatus, 'wrap', raw);
    if (finalGate) {
      setNotice({ kind: 'error', text: statusGateMessage(finalGate) });
      void load();
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      let fundingTx = saved?.txHash ?? '';
      if (!fundingTx) {
        fundingTx = await payOnLayer1({
          privateKeyHex: key.privateKey,
          keyType: key.keyType,
          l1Url: l1Chain.url,
          toAddress: custodyAddress,
          amount: raw,
          tokenId: asset.l1TokenId,
          memo,
          keys: signingKeys(wallet),
          beforeBroadcast: async ({ txHash }) => {
            savePendingRedemptionFunding({
              txHash,
              account: publicInfo.address,
              assetId: asset.assetId,
              amountRaw,
              memo,
              network: redeemNetwork,
            });
          },
        });
      }
      // One signed intent is retried while the L1 output confirms; a new nonce
      // per attempt would turn a lost response into a rejected replay.
      const intent = buildRedeemIntent({
        assetId: asset.assetId,
        account: publicInfo.address,
        amountRaw,
        destination: to,
        l1TxHash: fundingTx,
        network: redeemNetwork,
        nonce: newNonce(),
        expiry: Date.now() + 30 * 60_000,
      });
      const proof = signRedeemIntent(key, intent);
      let accepted: { id: string } | null = null;
      for (let attempt = 0; attempt < 6 && !accepted; attempt += 1) {
        try {
          accepted = await submitRedeemIntent(intent, proof, {
            apiUrl: getBridgeSettings().apiUrl,
            apiToken: getBridgeSettings().apiToken,
          });
        } catch (error) {
          if (error instanceof RedeemPendingError && attempt < 5) {
            await sleep(4000);
            continue;
          }
          throw error;
        }
      }
      if (!accepted) throw new Error(t('deposit.redeemPending'));
      clearPendingRedemptionFunding(fundingTx);
      setNotice({ kind: 'ok', text: t('bigBridge.wrapSent', { id: accepted.id }) });
      setAmount('');
      void load();
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }

  async function doUnwrap() {
    if (!asset || !wallet) return;
    if (!isUnlocked) {
      setNotice({ kind: 'error', text: t('bigBridge.err_unlock') });
      return;
    }
    const key = ethereumKey(wallet);
    if (!key) {
      setNotice({ kind: 'error', text: t('bigBridge.err_ec') });
      return;
    }
    if (amountError || raw === null) {
      setNotice({ kind: 'error', text: t(`bigBridge.err_${amountError ?? 'invalid'}`) });
      return;
    }

    // A probe failure or broken invariant means the issuer cannot verify what
    // it will pay; the ERC-20 transfer is irreversible, so stop here before
    // even showing/using a deposit address.
    const initialStatus = await readStatus(asset.assetId);
    const initialGate = statusGateFor(initialStatus, 'unwrap', raw);
    if (initialGate) {
      setNotice({ kind: 'error', text: statusGateMessage(initialGate) });
      void load();
      return;
    }
    if (!depositAddress) {
      setNotice({ kind: 'error', text: t('bigBridge.errNoAddress') });
      return;
    }
    if (!prepared) {
      setNotice({ kind: 'error', text: t('bigBridge.errFee') });
      return;
    }

    // The page may have been open since before the issuer paused, rotated its
    // Ethereum chain/contract or changed the limits. BIG.eth sent on a chain
    // the issuer does not watch cannot be settled from the app, so re-read
    // `/assets` before the approval sheet and again after it closes.
    let fresh: BigBridgeAsset | null = null;
    try {
      fresh = await getBigBridgeAsset();
    } catch {
      setNotice({ kind: 'error', text: t('bigBridge.notReady') });
      return;
    }
    const ready = checkUnwrapReadiness({
      amountRaw: raw,
      expectedToken: asset.evmToken,
      expectedChainId: ethChain.chainId,
      fresh,
    });
    if (!ready.ok) {
      setNotice({ kind: 'error', text: unwrapReadinessMessage(ready.reason) });
      void load();
      return;
    }
    setAsset(fresh);
    // Use the address from the same validated read; if it rotated since the
    // form loaded, the confirm sheet must show the new target.
    const target = (await getUnwrapDepositAddress(unwrapAccount).catch(() => null))?.address ?? '';
    if (!target) {
      setNotice({ kind: 'error', text: t('bigBridge.errNoAddress') });
      void load();
      return;
    }
    if (target !== depositAddress) setDepositAddress(target);
    // Re-check the live invariant right before approval (see the wrap path).
    const beforeStatus = await readStatus(asset.assetId);
    const beforeGate = statusGateFor(beforeStatus, 'unwrap', raw);
    if (beforeGate) {
      setNotice({ kind: 'error', text: statusGateMessage(beforeGate) });
      void load();
      return;
    }
    const approved = await confirmTx({
      title: t('bigBridge.unwrapTitle'),
      subtitle: `${t('bigBridge.unwrapConfirm', {
        amount: bridgeDisplayAmount(raw),
        address: target,
      })}\n${t('bigBridge.feeLine', { fee: formatUnits(prepared.maxFeeWei, 18) })}`,
    });
    if (!approved) return;

    // The sheet can stay open for a device unlock / WebAuthn prompt.
    let after: BigBridgeAsset | null = null;
    try {
      after = await getBigBridgeAsset();
    } catch {
      setNotice({ kind: 'error', text: t('bigBridge.notReady') });
      return;
    }
    const stillValid = checkUnwrapReadiness({
      amountRaw: raw,
      expectedToken: asset.evmToken,
      expectedChainId: ethChain.chainId,
      fresh: after,
    });
    if (!stillValid.ok) {
      setNotice({ kind: 'error', text: unwrapReadinessMessage(stillValid.reason) });
      void load();
      return;
    }
    // Never send to an address the user did not review, and never to the old
    // address after an issuer rotation.
    const confirmedTarget = (await getUnwrapDepositAddress(unwrapAccount).catch(() => null))?.address ?? '';
    if (!confirmedTarget || confirmedTarget.toLowerCase() !== target.toLowerCase()) {
      setNotice({ kind: 'error', text: t('bigBridge.errChanged') });
      void load();
      return;
    }
    // The sheet can stay open for a device unlock / WebAuthn prompt.
    const afterStatus = await readStatus(asset.assetId);
    const afterGate = statusGateFor(afterStatus, 'unwrap', raw);
    if (afterGate) {
      setNotice({ kind: 'error', text: statusGateMessage(afterGate) });
      void load();
      return;
    }
    setAsset(after);
    setBusy(true);
    setNotice(null);
    try {
      const sent = await sendTokenTransfer({
        privateKeyHex: key.privateKey,
        to: confirmedTarget,
        amount: raw,
        token: { address: asset.evmToken, symbol: 'BIG', name: 'Bigt-Ai', decimals: 6 },
        maxFeeWei: prepared.maxFeeWei,
        chain: getEthChain(),
      });
      setNotice({ kind: 'ok', text: t('bigBridge.unwrapSent', { hash: sent.hash }) });
      setAmount('');
      await load();
    } catch (error) {
      if (error instanceof FeeExceedsApprovalError) {
        setNotice({ kind: 'error', text: t('bigBridge.errFeeChanged') });
      } else {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      setBusy(false);
    }
  }

  const disabled = busy || loading || !asset || blocker !== null || amountError !== null
    || statusGate !== null;
  const route = '/ethereum' as Parameters<typeof router.push>[0];

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content} testID="big-bridge-screen">
      <Text style={styles.title}>{t('bigBridge.title')}</Text>
      <Text style={styles.subtitle}>{t('bigBridge.subtitle')}</Text>

      <View style={styles.tabs}>
        {(['wrap', 'unwrap'] as BridgeDirection[]).map((value) => (
          <TouchableOpacity
            key={value}
            style={[styles.tab, direction === value && styles.tabActive]}
            onPress={() => { setDirection(value); setNotice(null); setAmount(''); }}
          >
            <Text style={[styles.tabText, direction === value && styles.tabTextActive]}>
              {t(value === 'wrap' ? 'bigBridge.wrapTab' : 'bigBridge.unwrapTab')}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {loading ? (
        <View style={styles.card}><ActivityIndicator /></View>
      ) : !asset ? (
        <View style={styles.card}>
          <Text style={styles.error}>{t('bigBridge.unavailable')}</Text>
          <TouchableOpacity style={styles.secondary} onPress={() => void load()}>
            <Text style={styles.secondaryText}>{t('bigBridge.retry')}</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          {blocker === 'paused' ? <Text style={styles.error}>{t('bigBridge.paused')}</Text> : null}
          {blocker === 'unavailable' ? <Text style={styles.error}>{t('bigBridge.notReady')}</Text> : null}
          {blocker === 'wrong-network' ? (
            <Text style={styles.error}>{t('bigBridge.wrongNetwork', { chain: ethChain.name })}</Text>
          ) : null}
          {statusGate === 'cap' ? <Text style={styles.error}>{t('bigBridge.errCap')}</Text> : null}
          {statusGate === 'unknown' || statusGate === 'unverified' ? (
            <Text style={styles.error}>{t('bigBridge.statusGate')}</Text>
          ) : null}

          <View style={styles.card}>
            <Text style={styles.label}>{t('bigBridge.amount')}</Text>
            <TextInput
              style={styles.input}
              value={amount}
              onChangeText={setAmount}
              keyboardType="decimal-pad"
              placeholder={t('bigBridge.amountPh')}
              placeholderTextColor="#888"
              accessibilityLabel="big-bridge-amount"
            />
            <Text style={styles.hint}>
              {t(direction === 'wrap' ? 'bigBridge.limitsWrap' : 'bigBridge.limitsUnwrap', {
                min: bridgeDisplayAmount(direction === 'wrap' ? asset.minWrapRaw : asset.minUnwrapRaw),
                max: bridgeDisplayAmount(direction === 'wrap' ? asset.maxWrapRaw : asset.maxUnwrapRaw),
              })}
            </Text>
            <Text
              testID={direction === 'wrap' ? 'big-bridge-l1-balance' : 'big-bridge-eth-balance'}
              style={styles.hint}
            >
              {direction === 'wrap'
                ? (l1Balance === null
                  ? t('bigBridge.balanceUnknown')
                  : t('bigBridge.l1Balance', { amount: bridgeDisplayAmount(l1Balance) }))
                : (ethBalance === null
                  ? t('bigBridge.balanceUnknown')
                  : t('bigBridge.ethBalance', { amount: bridgeDisplayAmount(ethBalance) }))}
            </Text>

            {direction === 'wrap' ? (
              blocker === null ? (
                <>
                  <Text style={styles.label}>{t('bigBridge.custody')}</Text>
                  <Text selectable style={styles.mono}>{asset.l1CustodyAddress}</Text>
                  <Text style={styles.label}>{t('bigBridge.destination')}</Text>
                  <Text selectable style={styles.mono}>{destination || t('bigBridge.err_ec')}</Text>
                  <Text style={styles.hint}>{t('bigBridge.wrapHint')}</Text>
                </>
              ) : null
            ) : (
              <>
                <Text style={styles.label}>{t('bigBridge.depositAddress')}</Text>
                <Text selectable style={styles.mono}>{depositAddress || t('bigBridge.errNoAddress')}</Text>
                {depositAddress ? (
                  <TouchableOpacity
                    style={styles.secondary}
                    onPress={async () => {
                      await Clipboard.setStringAsync(depositAddress);
                      setNotice({ kind: 'ok', text: t('bigBridge.copied') });
                    }}
                  >
                    <Text style={styles.secondaryText}>{t('bigBridge.copy')}</Text>
                  </TouchableOpacity>
                ) : null}
                <Text style={styles.hint}>{t('bigBridge.unwrapHint', { token: asset.evmToken })}</Text>
                {unwrapAccount ? (
                  <Text style={styles.hint}>{t('bigBridge.payoutAccount', { account: unwrapAccount })}</Text>
                ) : null}
                {prepared ? (
                  <Text testID="big-bridge-fee" style={styles.hint}>
                    {t('bigBridge.feeLine', { fee: formatUnits(prepared.maxFeeWei, 18) })}
                  </Text>
                ) : null}
              </>
            )}

            <TouchableOpacity
              testID="big-bridge-submit"
              accessibilityRole="button"
              accessibilityState={{ disabled }}
              style={[styles.primary, disabled && styles.disabled]}
              disabled={disabled}
              onPress={() => void (direction === 'wrap' ? doWrap() : doUnwrap())}
            >
              {busy ? <ActivityIndicator color="#fff" /> : (
                <Text style={styles.primaryText}>
                  {t(direction === 'wrap' ? 'bigBridge.wrapAction' : 'bigBridge.unwrapAction')}
                </Text>
              )}
            </TouchableOpacity>
          </View>

          {status ? (
            <View style={styles.card}>
              <Text style={styles.label}>{t('bigBridge.statusTitle')}</Text>
              <Text testID="big-bridge-status-supply" style={styles.hint}>
                {t('bigBridge.statusSupply', {
                  supply: bridgeDisplayAmount(BigInt(status.supplyRaw)),
                  reserve: bridgeDisplayAmount(BigInt(status.reserveRaw)),
                })}
              </Text>
              <Text style={styles.hint}>
                {status.invariant.ok
                  ? t('bigBridge.statusOk')
                  : status.probeError
                    ? t('bigBridge.statusProbe', { reason: status.probeError })
                    : t('bigBridge.statusBad')}
              </Text>
            </View>
          ) : null}
        </>
      )}

      {notice ? (
        <Text style={notice.kind === 'error' ? styles.error : styles.ok}>{notice.text}</Text>
      ) : null}

      {pendingFunding.length > 0 ? (
        <View style={styles.card}>
          <Text style={styles.label}>{t('bigBridge.pendingFunding')}</Text>
          {pendingFunding.map((row) => (
            <Text
              key={row.txHash}
              testID={`big-bridge-pending-${row.txHash}`}
              style={styles.mono}
            >
              {row.txHash} · {bridgeDisplayAmount(BigInt(row.amountRaw))}
            </Text>
          ))}
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.label}>{t('bigBridge.history')}</Text>
        {history.length === 0 ? <Text style={styles.hint}>{t('bigBridge.emptyHistory')}</Text> : null}
        {history.map((row) => (
          <View key={`${row.hash}-${row.kind ?? 'deposit'}`} style={styles.row}>
            <Text style={styles.mono}>{row.kind ?? 'deposit'} · {row.amount}</Text>
            <Text style={styles.hint}>
              {t(`bigBridge.state_${row.status}`)}
              {row.payoutHash ? ` · ${row.payoutHash.slice(0, 12)}…` : ''}
            </Text>
            {row.kind === 'wrap' && row.payoutHash ? (
              <TouchableOpacity
                onPress={() => void Linking.openURL(ethExplorerTx(ethChain, row.payoutHash!))}
              >
                <Text style={styles.link}>{t('bigBridge.viewMint')}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ))}
      </View>

      <TouchableOpacity style={styles.secondary} onPress={() => router.push(route)}>
        <Text style={styles.secondaryText}>{t('bigBridge.openEthereum')}</Text>
      </TouchableOpacity>
      <Text style={styles.hint}>{t('bigBridge.trustNote')}</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, backgroundColor: theme.colors.groupped.background },
  content: { padding: 16, gap: 12, paddingBottom: 48 },
  title: { fontSize: 24, fontWeight: '700', color: theme.colors.text.primary },
  subtitle: { color: theme.colors.text.secondary },
  tabs: { flexDirection: 'row', gap: 8 },
  tab: { flex: 1, padding: 10, borderRadius: 10, backgroundColor: theme.colors.card.background, alignItems: 'center' },
  tabActive: { backgroundColor: theme.colors.primary },
  tabText: { color: theme.colors.text.primary, fontWeight: '600' },
  tabTextActive: { color: '#fff' },
  card: { backgroundColor: theme.colors.card.background, borderRadius: 14, padding: 14, gap: 8 },
  label: { fontWeight: '700', color: theme.colors.text.primary },
  input: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 10, color: theme.colors.text.primary },
  hint: { color: theme.colors.text.secondary, fontSize: 12 },
  mono: { fontFamily: MONO_FONT, color: theme.colors.text.primary, fontSize: 12 },
  primary: { backgroundColor: theme.colors.primary, borderRadius: 12, padding: 14, alignItems: 'center', marginTop: 6 },
  primaryText: { color: '#fff', fontWeight: '700' },
  disabled: { opacity: 0.5 },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 10, alignItems: 'center' },
  secondaryText: { color: theme.colors.text.primary, fontWeight: '600' },
  error: { color: theme.colors.error, fontSize: 13 },
  ok: { color: theme.colors.success, fontSize: 13 },
  link: { color: theme.colors.primary, fontSize: 12, fontWeight: '600' },
  row: { borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 6 },
}));
