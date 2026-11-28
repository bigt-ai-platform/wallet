import * as React from 'react';
import {
  ActivityIndicator, Linking, ScrollView, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native-unistyles';
import * as Clipboard from 'expo-clipboard';
import QRCode from 'react-native-qrcode-svg';
import { useWallet } from '@/state/wallet';
import { bigtAiKey, ethereumKey, signingKeys } from '@/lib/walletKeys';
import {
  buildRedeemIntent, newNonce, signRedeemIntent, submitRedeemIntent,
  RedeemPendingError,
} from '@/services/redeemIntent';
import { useTransactionConfirm } from '@/components/TransactionConfirm';
import WalletUnlock from '@/components/WalletUnlock';
import { httpService } from '@/services/http';
import { payOnLayer1 } from '@/services/transaction';
import { notifySystemMessage } from '@/services/systemMessages';
import {
  accountFromPrivateKey, FeeExceedsApprovalError, getErc20Balance, getIncomingNativeTransfers,
  prepareTokenTransfer, sendTokenTransfer, type PreparedTransfer,
} from '@/services/eth';
import {
  getBridgeDeposits, getBridgeSettings, getDepositAddress, getIssuerAssets,
  type BridgeDeposit, type DepositAddress,
} from '@/services/ethBridge';
import { checkRedeemReadiness } from '@/lib/redeemReadiness';
import {
  clearPendingRedemptionFunding, loadPendingRedemptionFundings, matchingPendingRedemptionFunding,
  redemptionMemo, savePendingRedemptionFunding, type PendingRedemptionFunding,
} from '@/services/redeemFunding';
import type { WalletAccountItem } from '@/types/api';
import { getEthChain } from '@/services/ethRpc';
import { formatUnits, parseUnits, shortAddress } from '@/lib/eth/units';
import { isAddress, requireAddress, toChecksumAddress } from '@/lib/eth/address';
import { DEPOSIT_ASSETS, findDepositAsset, type DepositNetwork } from '@/lib/depositAssets';
import { MONO_FONT } from '@/constants/fonts';

/**
 * Deposit (exchange style): pick coin -> pick network -> address + QR + memo.
 *
 * For USDT on Ethereum the address is the issuer's (or the user's own, when the
 * issuer API assigns one) and the issuer credits the same amount of the USDT
 * token created on the L1 order chain to this wallet's L1 address. The wallet
 * can also pay the deposit from its own Ethereum balance.
 */

type Step = 'coin' | 'network' | 'address';

/** Navigation helper: the generated typed-route union lags behind new screens. */
type RouteTarget = Parameters<ReturnType<typeof useRouter>['push']>[0];

/** Small delay between redemption retries while the L1 transfer confirms. */
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export default function DepositScreen() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const params = useLocalSearchParams<{ coin?: string; network?: string }>();
  const confirmTx = useTransactionConfirm();
  const { isUnlocked, publicInfo, getUnlockedWallet } = useWallet();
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

  const l1Chain = React.useMemo(
    () => httpService.getL1Chains().find((c) => c.chainId === 'ordermatch') ?? httpService.getL1Chains()[0],
    []
  );

  // A route param (e.g. from the Ethereum screen's Deposit button) opens the
  // flow at the network/address step for that asset.
  const initialCoin = DEPOSIT_ASSETS.find((a) => a.coin === params.coin);
  const initialNetwork =
    initialCoin && params.network
      ? initialCoin.networks.find((n) => n.id === params.network)
      : undefined;
  const [step, setStep] = React.useState<Step>(
    initialCoin ? (initialNetwork ? 'address' : 'network') : 'coin'
  );
  const [coin, setCoin] = React.useState(initialCoin?.coin ?? 'USDT');
  const [network, setNetwork] = React.useState<DepositNetwork | null>(initialNetwork ?? null);
  const [search, setSearch] = React.useState('');
  const [target, setTarget] = React.useState<DepositAddress | null>(null);
  // Identity of the lookup that produced `target`: account|coin|network. A
  // response for another selection must never be shown or copied.
  const [targetKey, setTargetKey] = React.useState('');
  const targetRequest = React.useRef(0);
  const [targetError, setTargetError] = React.useState('');
  const [loading, setLoading] = React.useState(false);

  const [sourceBalance, setSourceBalance] = React.useState<bigint>(0n);
  const [history, setHistory] = React.useState<BridgeDeposit[]>([]);

  const [amount, setAmount] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  // Fee preview for "pay from this wallet" (mirrors /withdraw): the amount the
  // user approves includes a maximum fee they can actually see, whatever
  // authentication path the confirm sheet takes.
  const [prepared, setPrepared] = React.useState<PreparedTransfer | null>(null);
  const [preparing, setPreparing] = React.useState(false);
  const [feeTick, setFeeTick] = React.useState(0);

  const [redeemAmount, setRedeemAmount] = React.useState('');
  const [redeemDestination, setRedeemDestination] = React.useState('');
  const [redeemFundingTx, setRedeemFundingTx] = React.useState('');
  const [l1Balances, setL1Balances] = React.useState<WalletAccountItem[]>([]);
  const [issuerUsdtTokenId, setIssuerUsdtTokenId] = React.useState('');
  const [pendingFundings, setPendingFundings] = React.useState<PendingRedemptionFunding[]>([]);
  const [redemptionAddress, setRedemptionAddress] = React.useState('');
  const [redeeming, setRedeeming] = React.useState(false);
  const redeemInFlight = React.useRef(false);
  const [redeemError, setRedeemError] = React.useState('');
  const [redeemNotice, setRedeemNotice] = React.useState('');

  const bridge = getBridgeSettings();
  const min = Number(bridge.minUsdt || '0');
  const asset = findDepositAsset(coin);
  const networks = asset?.networks ?? [];
  // The wallet signs/reads on one configured EVM chain; a network on another
  // chain would show a contract that does not exist there.
  const ethChainId = getEthChain().id;
  // The address/QR is valid only for this exact beneficiary, asset and network.
  // A bridge deposit is attributed to the **L1** account (the issuer keys its
  // per-user address by that id); native ETH is paid to our own EVM account.
  const beneficiary = network?.direct ? account : (publicInfo?.address ?? '');
  const currentTargetKey = beneficiary && network
    ? `${beneficiary}|${coin}|${network.id}|${network.direct ? 'direct' : 'bridge'}`
    : '';
  const activeTarget = target && targetKey && targetKey === currentTargetKey
    && isAddress(target.address)
    ? target
    : null;

  const clearTarget = React.useCallback(() => {
    // Invalidate any in-flight lookup as well: a late response is stale.
    targetRequest.current += 1;
    setTarget(null);
    setTargetKey('');
    setTargetError('');
    setLoading(false);
  }, []);

  const loadAddress = React.useCallback(async () => {
    if (!network) {
      clearTarget();
      return;
    }
    const requestKey = network.direct
      ? (account ? `${account}|${coin}|${network.id}|direct` : '')
      : (publicInfo?.address
        ? `${publicInfo.address}|${coin}|${network.id}|bridge`
        : '');
    if (!requestKey) {
      clearTarget();
      if (!network.direct) setTargetError(t('deposit.notConfigured'));
      return;
    }
    const generation = ++targetRequest.current;
    setTarget(null);
    setTargetKey('');
    setTargetError('');
    // Direct assets (native ETH) are paid to our own address; no issuer.
    if (network.direct) {
      if (!account || !isAddress(account)) {
        clearTarget();
        setTargetError(t('eth.errAddress'));
        return;
      }
      setLoading(false);
      setTarget({ address: toChecksumAddress(account), source: 'static' });
      setTargetKey(requestKey);
      return;
    }
    setLoading(true);
    try {
      // The issuer keys a per-user address by the L1 account (the same id
      // `/deposits` uses), so a Binance-style allocation is stable per wallet.
      // There is no EVM-account fallback: crediting is matched by the L1
      // beneficiary, not by whichever 0x key happens to sign.
      if (!publicInfo?.address) {
        setTarget(null);
        setTargetKey('');
        setTargetError(t('deposit.notConfigured'));
        return;
      }
      const next = await getDepositAddress(publicInfo.address, coin.toLowerCase());
      if (generation !== targetRequest.current) return;
      setTarget(next);
      setTargetKey(next ? requestKey : '');
      if (!next) setTargetError(t('deposit.notConfigured'));
    } catch (e) {
      if (generation !== targetRequest.current) return;
      setTarget(null);
      setTargetKey('');
      setTargetError((e as Error).message || t('deposit.notConfigured'));
    } finally {
      if (generation === targetRequest.current) setLoading(false);
    }
  }, [account, publicInfo?.address, network, coin, t, clearTarget]);

  // Switching asset/network must never leave the previous destination visible
  // (or copyable) while the new lookup is in flight.
  React.useEffect(() => {
    clearTarget();
    setHistory([]);
    setPrepared(null);
    setAmount('');
  }, [account, coin, network?.id, clearTarget]);

  const loadBalancesAndHistory = React.useCallback(async () => {
    if (!account || !network) return;
    if (network.direct) {
      try {
        const rows = await getIncomingNativeTransfers(account, getEthChain());
        setHistory(rows.map((r) => ({
          hash: r.hash,
          amount: formatUnits(r.amount, r.decimals, locale),
          status: 'credited' as const,
        })));
      } catch {
        setHistory([]);
      }
      return;
    }
    try {
      setSourceBalance(await getErc20Balance(network.tokenAddress, account, getEthChain()));
    } catch {
      setSourceBalance(0n);
    }
    // L1 credit destination on the order chain. The redemption send spends
    // every key (`payOnLayer1` uses signingKeys), so the balance shown here must
    // merge all keys too — a dual-key wallet whose USDT sits on the EC key must
    // still be redeemable. Keep the raw rows to match the canonical token id.
    if (wallet && l1Chain) {
      try {
        const res = await httpService.getBalancesForKeysOn(l1Chain.url, signingKeys(wallet));
        setL1Balances(res.data ?? []);
      } catch {
        setL1Balances([]);
      }
    }
    if (publicInfo?.address) {
      try {
        const remote = await getBridgeDeposits(publicInfo.address, coin.toLowerCase());
        // Keep locally-sent deposits the issuer has not reported yet.
        setHistory((prev) => {
          const localOnly = prev.filter((p) => !remote.some((r) => r.hash === p.hash));
          return [...remote, ...localOnly];
        });
      } catch {
        /* keep the local history when the API is unreachable */
      }
    }
  }, [account, network, wallet, l1Chain, publicInfo?.address, coin, locale, t]);

  React.useEffect(() => {
    if (step === 'address') void loadAddress();
  }, [step, loadAddress]);

  React.useEffect(() => {
    if (step === 'address') void loadBalancesAndHistory();
  }, [step, loadBalancesAndHistory]);

  // Estimate the ERC-20 transfer fee for the pay-from-wallet card. Re-runs when
  // the amount, destination or preset changes, and after a rejected fee.
  React.useEffect(() => {
    let cancelled = false;
    setPrepared(null);
    setPreparing(false);
    if (!network || network.direct || !activeTarget || !privateKey || !amount) return undefined;
    if (!network.tokenAddress || !isAddress(activeTarget.address)) return undefined;
    let raw: bigint;
    try {
      raw = parseUnits(amount, network.decimals);
    } catch {
      return undefined;
    }
    if (raw <= 0n) return undefined;
    setPreparing(true);
    void (async () => {
      try {
        const next = await prepareTokenTransfer({
          privateKeyHex: privateKey,
          token: { address: network.tokenAddress, symbol: coin, decimals: network.decimals },
          to: activeTarget.address,
          amount: raw,
          chain: getEthChain(),
          preset: 'standard',
        });
        if (!cancelled) setPrepared(next);
      } catch {
        if (!cancelled) setPrepared(null);
      } finally {
        if (!cancelled) setPreparing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, activeTarget?.address, network?.id, network?.tokenAddress, network?.decimals, coin, privateKey, feeTick]);

  // The issuer publishes the L1 address a redemption must pay and the
  // canonical token id; without them the card cannot fund the intent and stays
  // disabled (fail closed). Both come from the SAME catalog row, resolved by
  // the stable asset id so a same-named token can never be selected.
  const refreshIssuerUsdt = React.useCallback(async (): Promise<{
    l1TokenId: string;
    redemptionAddress: string;
  }> => {
    if (!bridge.apiUrl) return { l1TokenId: '', redemptionAddress: '' };
    const items = await getIssuerAssets();
    const row = items.find(a => a.assetId.toLowerCase() === 'usdt');
    const tokenId = row?.l1TokenId ?? '';
    const next = { l1TokenId: tokenId, redemptionAddress: row?.redemptionAddress ?? '' };
    setIssuerUsdtTokenId(next.l1TokenId);
    setRedemptionAddress(next.redemptionAddress);
    return next;
  }, [bridge.apiUrl]);

  React.useEffect(() => {
    if (!bridge.apiUrl) {
      setRedemptionAddress('');
      setIssuerUsdtTokenId('');
      return undefined;
    }
    let cancelled = false;
    void (async () => {
      try {
        if (!cancelled) await refreshIssuerUsdt();
      } catch {
        if (!cancelled) {
          setRedemptionAddress('');
          setIssuerUsdtTokenId('');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [bridge.apiUrl, refreshIssuerUsdt]);

  // A funding payment sent before a reload/rejection must be reused, not sent twice.
  React.useEffect(() => {
    setPendingFundings(loadPendingRedemptionFundings());
  }, []);

  const l1Usdt = React.useMemo(() => {
    if (!l1Balances.length || !issuerUsdtTokenId) return null;
    // The issuer's canonical token id is required for a new payment. Name
    // matching is deliberately not used: a same-named token must not be sent.
    const found = l1Balances.find(
      (b) => b.tokenid?.toLowerCase() === issuerUsdtTokenId.toLowerCase(),
    );
    return found ?? null;
  }, [l1Balances, issuerUsdtTokenId]);

  const l1Balance = l1Usdt
    ? `${l1Usdt.balance} ${l1Usdt.tokenname || 'USDT'}`
    : t('deposit.l1Unavailable');
  const redeemNetwork = httpService.getUseTestnet() ? 'Test' : 'Mainnet';
  const resumableFunding = pendingFundings.filter((entry) => (
    entry.account === publicInfo?.address
    && entry.network === redeemNetwork
    && entry.assetId.toLowerCase() === 'usdt'
  ));

  // Shown to manual senders: the L1 payment must carry this exact memo so the
  // issuer can bind the return to this account.
  const fundingMemoPreview = React.useMemo(() => {
    if (!publicInfo?.address) return '';
    try {
      const raw = parseUnits(redeemAmount, l1Usdt?.decimals ?? 6);
      if (raw <= 0n) return '';
      return redemptionMemo('usdt', raw.toString(), publicInfo.address);
    } catch {
      return '';
    }
  }, [redeemAmount, l1Usdt, publicInfo?.address]);

  const copy = async (value: string) => {
    await Clipboard.setStringAsync(value);
    setNotice(t('eth.copied'));
  };

  // Exchange style: the QR is the bare address, readable by any wallet/exchange.
  // Never fall back to an unvalidated string: a malformed issuer response must
  // not become a copy/scan target.
  const displayAddress = React.useMemo(() => {
    if (!activeTarget) return '';
    try {
      return toChecksumAddress(activeTarget.address);
    } catch {
      return '';
    }
  }, [activeTarget]);

  const minDeposit = network && !network.direct && min > 0 ? bridge.minUsdt : '';

  const submitFromWallet = async () => {
    if (!activeTarget || !network || !privateKey || sending) return;
    let raw: bigint;
    try {
      raw = parseUnits(amount, network.decimals);
    } catch {
      setError(t('eth.errAmount'));
      return;
    }
    if (raw <= 0n) {
      setError(t('eth.errAmount'));
      return;
    }
    if (min > 0 && Number(amount) < min) {
      setError(t('deposit.errMin', { amount: bridge.minUsdt }));
      return;
    }
    if (raw > sourceBalance) {
      setError(t('eth.errInsufficient'));
      return;
    }
    if (!isAddress(activeTarget.address)) {
      setError(t('eth.errAddress'));
      return;
    }
    // The fee is part of what the user approves. Without a fresh estimate there
    // is no ceiling to bind, so refuse instead of sending with an open fee.
    if (!prepared) {
      setError(t('eth.feeUnknown'));
      return;
    }
    // Claim the action before the approval sheet so a second tap cannot start a
    // second transfer while the first is being confirmed.
    setSending(true);
    setError('');
    try {
      const token = { address: network.tokenAddress, symbol: coin, decimals: network.decimals };
      const chain = getEthChain();
      const approved = await confirmTx({
        title: t('deposit.title'),
        // The sheet repeats the amount, full destination, network and fee
        // ceiling, so every authentication path (device unlock, WebAuthn,
        // password) approves the same numbers shown on the card.
        subtitle: `${t('deposit.confirmSubtitle', {
          amount: formatUnits(raw, network.decimals, locale),
          coin,
          to: activeTarget.address,
        })}\n${t('deposit.infoNetwork')}: ${network.name}\n${t('transaction.networkFee', {
          fee: formatUnits(prepared.maxFeeWei, 18, locale),
          token: chain.nativeSymbol,
        })}`,
      });
      if (!approved) {
        setSending(false);
        return;
      }
      const sent = await sendTokenTransfer({
        privateKeyHex: privateKey,
        token,
        to: activeTarget.address,
        amount: raw,
        chain,
        // Bind the send to the fee the user just approved.
        maxFeeWei: prepared.maxFeeWei,
      });
      const row: BridgeDeposit = {
        hash: sent.hash,
        amount: formatUnits(raw, network.decimals, locale),
        status: 'pending',
      };
      setHistory((prev) => [row, ...prev]);
      setNotice(t('deposit.sentNotice', { hash: sent.hash.slice(0, 10) }));
      notifySystemMessage({
        tone: 'success',
        title: t('deposit.title'),
        body: t('deposit.sentNotice', { hash: sent.hash.slice(0, 10) }),
      });
      setAmount('');
      void loadBalancesAndHistory();
    } catch (e) {
      if (e instanceof FeeExceedsApprovalError) {
        // The estimate rose above the sheet; nothing was broadcast. Re-estimate
        // so the next review shows the higher fee the user must approve.
        setError(t('withdraw.errFeeChanged'));
        setFeeTick((n) => n + 1);
        return;
      }
      setError((e as Error).message || t('eth.errSend'));
    } finally {
      setSending(false);
    }
  };

  const submitRedeem = async () => {
    if (redeemInFlight.current) return;
    redeemInFlight.current = true;
    setRedeeming(true);
    try { await reviewRedeem(); } finally {
      redeemInFlight.current = false;
      setRedeeming(false);
    }
  };

  const reviewRedeem = async () => {
    setRedeemError('');
    setRedeemNotice('');
    if (!wallet || !publicInfo?.address) {
      setRedeemError(t('deposit.redeemUnavailable'));
      return;
    }
    if (!bridge.apiUrl) {
      setRedeemError(t('deposit.redeemNotConfigured'));
      return;
    }

    let raw: bigint;
    try {
      raw = parseUnits(redeemAmount, l1Usdt?.decimals ?? 6);
    } catch {
      setRedeemError(t('deposit.redeemErrAmount'));
      return;
    }
    if (raw <= 0n) {
      setRedeemError(t('deposit.redeemErrAmount'));
      return;
    }
    const amountRaw = raw.toString();
    const memo = redemptionMemo('usdt', amountRaw, publicInfo.address);

    // Resume a saved return BEFORE requiring a spendable balance: a user who
    // returned their whole balance still has a pending payment to submit.
    const providedFunding = redeemFundingTx.trim();
    const saved = providedFunding
      ? null
      : matchingPendingRedemptionFunding(
        publicInfo.address, 'usdt', amountRaw, redeemNetwork,
      );
    let fundingTx = providedFunding || saved?.txHash || '';
    // Address a NEW payment goes to. Re-read below: the page may have been open
    // since before the issuer paused redemption or reissued the token.
    let payAddress = redemptionAddress;
    let fundingTokenId = '';
    let expectedTokenId = '';

    if (!fundingTx) {
      if (!l1Chain) {
        setRedeemError(t('deposit.redeemUnavailable'));
        return;
      }
      // The L1 return is irreversible and the issuer funds nothing after it, so
      // confirm the offer is still live *now* rather than when the page opened.
      let fresh: { l1TokenId: string; redemptionAddress: string };
      try {
        fresh = await refreshIssuerUsdt();
      } catch {
        setRedeemError(t('deposit.redeemNotConfigured'));
        return;
      }
      const readiness = checkRedeemReadiness({ expectedTokenId: issuerUsdtTokenId || fresh.l1TokenId, fresh });
      if (!readiness.ok) {
        setRedeemError(t(readiness.reason === 'token-changed'
          ? 'deposit.redeemNoTokenId'
          : 'deposit.redeemNoRedemption'));
        return;
      }
      payAddress = fresh.redemptionAddress;
      expectedTokenId = fresh.l1TokenId;
      const balance = l1Balances.find(b => b.tokenid?.toLowerCase() === fresh.l1TokenId.toLowerCase());
      if (!balance || balance.decimals !== (l1Usdt?.decimals ?? 6)) {
        setRedeemError(t('deposit.redeemNoL1'));
        return;
      }
      fundingTokenId = balance.tokenid;
    }

    let destination: string;
    try {
      destination = requireAddress(redeemDestination.trim());
    } catch {
      setRedeemError(t('deposit.redeemErrDestination'));
      return;
    }

    const key = bigtAiKey(wallet);
    if (!key?.privateKey) {
      setRedeemError(t('deposit.redeemUnavailable'));
      return;
    }

    // Claim the action before the approval sheet: a second tap must not start a
    // second L1 transfer while the first is being confirmed.
    const approved = await confirmTx({
      title: t('deposit.redeemTitle'),
      subtitle: fundingTx
        ? `${t('deposit.redeemConfirmExisting', {
          amount: redeemAmount,
          destination,
        })}\n${t('deposit.infoNetwork')}: ${t('eth.title')}`
        : `${t('deposit.redeemConfirm', {
          amount: redeemAmount,
          token: 'USDT',
          address: payAddress,
          destination,
        })}\n${t('deposit.infoNetwork')}: ${t('eth.title')}`,
    });
    if (!approved) {
      setRedeeming(false);
      return;
    }

    // The sheet can stay open for a while (device unlock, password, WebAuthn).
    // Re-check the offer the user actually approved: a pause or an address
    // rotation during approval must not send the return to a stale address.
    if (!fundingTx) {
      let after: { l1TokenId: string; redemptionAddress: string };
      try {
        after = await refreshIssuerUsdt();
      } catch {
        setRedeemError(t('deposit.redeemNotConfigured'));
        return;
      }
      const stillValid = checkRedeemReadiness({
        expectedTokenId,
        expectedAddress: payAddress,
        fresh: after,
      });
      if (!stillValid.ok) {
        setRedeemError(t(stillValid.reason === 'token-changed'
          ? 'deposit.redeemNoTokenId'
          : 'deposit.redeemNoRedemption'));
        return;
      }
    }

    try {
      if (saved) {
        setRedeemFundingTx(fundingTx);
        setRedeemNotice(t('deposit.redeemReuseFunding', { hash: `${fundingTx.slice(0, 12)}…` }));
      }
      if (!fundingTx) {
        fundingTx = await payOnLayer1({
          privateKeyHex: key.privateKey,
          keyType: key.keyType,
          keys: signingKeys(wallet),
          l1Url: httpService.l1Bases(l1Chain!.url)[0] ?? l1Chain!.url,
          toAddress: payAddress,
          amount: raw,
          tokenId: fundingTokenId,
          // Binds the L1 return to the account signing this intent; the issuer
          // recomputes and requires this exact memo.
          memo,
          // Persist the signed return before it is submitted: a lost response
          // or reload must resume this outpoint, never send a second transfer.
          beforeBroadcast: ({ txHash }) => {
            setRedeemFundingTx(txHash);
            savePendingRedemptionFunding({
              txHash,
              account: publicInfo.address,
              assetId: 'usdt',
              amountRaw,
              memo,
              network: redeemNetwork,
            });
            setPendingFundings(loadPendingRedemptionFundings());
          },
        });
        setRedeemFundingTx(fundingTx);
        savePendingRedemptionFunding({
          txHash: fundingTx,
          account: publicInfo.address,
          assetId: 'usdt',
          amountRaw,
          memo,
          network: redeemNetwork,
        });
        setPendingFundings(loadPendingRedemptionFundings());
      }

      const intent = buildRedeemIntent({
        assetId: 'usdt',
        account: publicInfo.address,
        amountRaw,
        destination,
        // The issuer refuses a release without a confirmed L1 return for this
        // exact token, amount and address.
        l1TxHash: fundingTx,
        network: redeemNetwork,
        nonce: newNonce(),
        expiry: Date.now() + 10 * 60_000,
      });
      const proof = signRedeemIntent(key, intent);

      // A fresh L1 transfer needs a moment to reach finality on the node the
      // issuer reads; the request is retryable until then (nothing is reserved).
      let result: { id: string; status: string } | null = null;
      for (let attempt = 0; attempt < 10 && !result; attempt += 1) {
        try {
          result = await submitRedeemIntent(intent, proof, {
            apiUrl: bridge.apiUrl,
            apiToken: bridge.apiToken,
          });
        } catch (e) {
          if (e instanceof RedeemPendingError && attempt < 9) {
            setRedeemNotice(t('deposit.redeemPending'));
            await sleep(3000);
            continue;
          }
          throw e;
        }
      }
      if (!result) throw new Error(t('deposit.redeemPending'));

      setRedeemNotice(t('deposit.redeemSent', { id: result.id }));
      notifySystemMessage({
        tone: 'success',
        title: t('deposit.redeemTitle'),
        body: t('deposit.redeemSent', { id: result.id }),
      });
      setRedeemAmount('');
      setRedeemDestination('');
      setRedeemFundingTx('');
      // Clear only the return the issuer accepted; other pending returns stay.
      clearPendingRedemptionFunding(fundingTx);
      setPendingFundings(loadPendingRedemptionFundings());
      void loadBalancesAndHistory();
    } catch (e) {
      const message = (e as Error).message || t('deposit.redeemUnavailable');
      setRedeemError(fundingTx
        ? `${message} — ${t('deposit.redeemRetry', { hash: `${fundingTx.slice(0, 12)}…` })}`
        : message);
    } finally {
      setRedeeming(false);
    }
  };

  if (!isUnlocked) {
    return (
      <View style={s.container} testID="deposit-screen">
        <Header title={t('deposit.title')} onBack={() => router.back()} />
        <WalletUnlock />
      </View>
    );
  }

  if (!isEc) {
    return (
      <View style={s.container} testID="deposit-screen">
        <Header title={t('deposit.title')} onBack={() => router.back()} />
        <View style={s.content}>
          <View style={s.card} testID="deposit-ec-gate">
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
    <View style={s.container} testID="deposit-screen">
      <Header
        title={step === 'coin' ? t('deposit.title') : step === 'network' ? t('deposit.selectNetwork') : t('deposit.addressTitle', { coin })}
        onBack={() => {
          if (step === 'address') setStep('network');
          else if (step === 'network') setStep('coin');
          else router.back();
        }}
      />
      <ScrollView contentContainerStyle={s.content}>
        {/* Exchange-style entry: Deposit | Withdraw, plus the fiat (P2P) path. */}
        <View style={s.tabs} testID="deposit-tabs">
          <TouchableOpacity style={[s.tab, s.tabOn]} accessibilityRole="button">
            <Text style={[s.tabText, s.tabTextOn]}>{t('deposit.tabDeposit')}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={s.tab}
            onPress={() => router.push('/withdraw' as RouteTarget)}
            accessibilityRole="button"
            testID="deposit-tab-withdraw"
          >
            <Text style={s.tabText}>{t('deposit.tabWithdraw')}</Text>
          </TouchableOpacity>
        </View>
        <TouchableOpacity style={s.fiatLink} onPress={() => router.push('/p2p' as RouteTarget)} accessibilityRole="button">
          <Text style={s.link}>{t('deposit.fiatLink')}</Text>
        </TouchableOpacity>

        {error ? <Text style={s.error} testID="deposit-error">{error}</Text> : null}
        {notice ? <Text style={s.notice} testID="deposit-notice">{notice}</Text> : null}

        {step === 'coin' ? (
          <View style={s.card}>
            <Text style={s.cardTitle}>{t('deposit.selectCoin')}</Text>
            <TextInput
              style={s.input}
              value={search}
              onChangeText={setSearch}
              placeholder={t('deposit.searchPh')}
              autoCapitalize="none"
              testID="deposit-search"
            />
            {DEPOSIT_ASSETS.filter(
              (a) => !search || a.coin.toLowerCase().includes(search.toLowerCase()) || a.name.toLowerCase().includes(search.toLowerCase())
            ).map((a) => (
              <TouchableOpacity
                key={a.coin}
                style={s.row}
                onPress={() => { setCoin(a.coin); setStep('network'); }}
                accessibilityRole="button"
                testID={`deposit-coin-${a.coin}`}
              >
                <AssetBadge coin={a.coin} />
                <View style={{ flex: 1 }}>
                  <Text style={s.rowTitle}>{a.coin}</Text>
                  <Text style={s.meta}>{a.name}</Text>
                </View>
                <Text style={s.chevron}>›</Text>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}

        {step === 'network' ? (
          <View style={s.card}>
            <Text style={s.cardTitle}>{t('deposit.selectNetwork')}</Text>
            <Text style={s.warn}>{t('deposit.networkWarn')}</Text>
            {networks.map((n) => {
              const offChain = n.chain !== ethChainId;
              return (
                <TouchableOpacity
                  key={n.id}
                  style={[s.row, offChain && s.btnDisabled]}
                  onPress={() => { setNetwork(n); setHistory([]); setStep('address'); }}
                  disabled={offChain}
                  accessibilityRole="button"
                  testID={`deposit-network-${n.id}`}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={s.rowTitle}>{n.name}</Text>
                    <Text style={s.meta}>
                      {t('deposit.arrival', { count: n.confirmations })}
                      {!n.direct && min > 0 ? ` · ${t('deposit.min', { amount: bridge.minUsdt })}` : ''}
                    </Text>
                    <Text style={s.meta}>
                      {t('deposit.creditedTo')}: {n.direct ? t('deposit.thisWallet') : t('deposit.l1Network', { chain: l1Chain?.name || 'L1' })}
                    </Text>
                    {offChain ? <Text style={s.warn}>{t('deposit.wrongChain', { chain: getEthChain().name })}</Text> : null}
                  </View>
                  <Text style={s.chevron}>›</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}

        {step === 'address' && network ? (
          <>
            {loading ? <ActivityIndicator style={{ padding: 24 }} /> : null}
            {targetError ? (
              <View style={s.card}>
                <Text style={s.warn}>{targetError}</Text>
                <TouchableOpacity style={s.btn} onPress={() => router.push('/settings')} testID="deposit-open-settings">
                  <Text style={s.btnText}>{t('deposit.openSettings')}</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            {activeTarget ? (
              <View style={s.card} testID="deposit-address-card">
                <Text style={s.cardTitle}>{t('deposit.addressTitle', { coin })}</Text>
                <View style={s.qrBox}>
                  <QRCode value={displayAddress} size={190} backgroundColor="#fff" color="#000" />
                </View>
                <Text style={s.label}>{t('deposit.addressLabel')}</Text>
                <Text style={s.address} selectable testID="deposit-address">{displayAddress}</Text>
                <TouchableOpacity style={s.btnSmall} onPress={() => void copy(displayAddress)} testID="deposit-copy-address">
                  <Text style={s.btnSmallText}>{t('eth.copyAddress')}</Text>
                </TouchableOpacity>
                {activeTarget.memo ? (
                  <View style={s.memoBox} testID="deposit-memo">
                    <Text style={s.label}>{t('deposit.memoLabel')}</Text>
                    <Text style={s.address} selectable>{activeTarget.memo}</Text>
                    <Text style={s.warn}>{t('deposit.memoWarning')}</Text>
                  </View>
                ) : null}
                <View style={s.infoList}>
                  <InfoRow label={t('deposit.infoNetwork')} value={network.name} />
                  {minDeposit ? <InfoRow label={t('deposit.infoMin')} value={`${minDeposit} ${coin}`} /> : null}
                  <InfoRow label={t('deposit.infoArrival')} value={t('deposit.arrival', { count: network.confirmations })} />
                  <InfoRow
                    label={t('deposit.creditedTo')}
                    value={network.direct ? t('deposit.thisWallet') : (publicInfo?.address ? shortAddress(publicInfo.address) : '-')}
                  />
                  {l1Balance && !network.direct ? <InfoRow label={t('deposit.infoBalance')} value={l1Balance} testID="deposit-l1-balance" /> : null}
                </View>
                <Text style={s.warn} testID="deposit-warning">
                  {t('eth.depositWarn', { symbol: coin, network: network.name })}
                </Text>
                {network.direct ? null : (
                  <Text style={s.meta}>{activeTarget.source === 'api' ? t('deposit.issuerPerUser') : t('deposit.issuerStatic')}</Text>
                )}
                {minDeposit ? <Text style={s.meta}>{t('deposit.min', { amount: minDeposit })}</Text> : null}
                {network.direct ? <Text style={s.meta}>{t('deposit.directNote')}</Text> : null}
              </View>
            ) : null}

            {activeTarget && !network.direct ? (
              <View style={s.card} testID="deposit-pay-card">
                <Text style={s.cardTitle}>{t('deposit.payFromWallet')}</Text>
                <Text style={s.meta}>{t('eth.available', { amount: formatUnits(sourceBalance, network.decimals, locale), symbol: coin })}</Text>
                <TextInput
                  style={s.input}
                  value={amount}
                  onChangeText={setAmount}
                  placeholder="0.0"
                  keyboardType="decimal-pad"
                  testID="deposit-amount"
                />
                <Text style={s.meta} testID="deposit-fee">
                  {preparing
                    ? t('eth.estimating')
                    : prepared
                      ? t('eth.feeLine', {
                        fee: formatUnits(prepared.maxFeeWei, 18, locale),
                        gas: prepared.gasLimit.toString(),
                      })
                      : t('eth.feeUnknown')}
                </Text>
                <TouchableOpacity
                  style={[s.btn, (sending || !prepared) && s.btnDisabled]}
                  onPress={() => void submitFromWallet()}
                  disabled={sending || !prepared}
                  accessibilityRole="button"
                  testID="deposit-submit"
                >
                  <Text style={s.btnText}>{sending ? t('eth.sending') : t('deposit.submit')}</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            {network && !network.direct && coin === 'USDT' ? (
              <View style={s.card} testID="redeem-card">
                <Text style={s.cardTitle}>{t('deposit.redeemTitle')}</Text>
                <Text style={s.meta}>{t('deposit.redeemDesc')}</Text>
                {!bridge.apiUrl ? <Text style={s.warn}>{t('deposit.redeemNotConfigured')}</Text> : null}
                {l1Balance ? <Text style={s.meta}>{l1Balance}</Text> : null}
                {redemptionAddress ? (
                  <Text style={s.meta} testID="redeem-funding-hint">
                    {t('deposit.redeemFundingHint', { address: redemptionAddress })}
                  </Text>
                ) : null}
                {fundingMemoPreview ? (
                  <Text style={s.meta} testID="redeem-memo-hint">
                    {t('deposit.redeemMemoHint', { memo: fundingMemoPreview })}
                  </Text>
                ) : null}
                {resumableFunding.length > 0 ? (
                  <View testID="redeem-pending-list">
                    <Text style={s.meta}>{t('deposit.redeemPendingList')}</Text>
                    {resumableFunding.map((entry) => (
                      <TouchableOpacity
                        key={entry.txHash}
                        onPress={() => {
                          setRedeemAmount(formatUnits(
                            BigInt(entry.amountRaw),
                            l1Usdt?.decimals ?? 6,
                            locale,
                          ));
                          setRedeemFundingTx(entry.txHash);
                          setRedeemError('');
                        }}
                        accessibilityRole="button"
                        testID={`redeem-pending-${entry.txHash}`}
                      >
                        <Text style={s.meta}>
                          {formatUnits(BigInt(entry.amountRaw), l1Usdt?.decimals ?? 6, locale)}
                          {' USDT · '}
                          {entry.txHash.slice(0, 12)}…
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                ) : null}
                <TextInput
                  style={s.input}
                  value={redeemAmount}
                  onChangeText={(v) => { setRedeemAmount(v); setRedeemFundingTx(''); setRedeemError(''); }}
                  placeholder={t('deposit.redeemAmountPh')}
                  keyboardType="decimal-pad"
                  testID="redeem-amount"
                />
                <TextInput
                  style={s.input}
                  value={redeemDestination}
                  onChangeText={(v) => { setRedeemDestination(v); setRedeemError(''); }}
                  placeholder={t('deposit.redeemDestinationPh')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="redeem-destination"
                />
                <TextInput
                  style={s.input}
                  value={redeemFundingTx}
                  onChangeText={setRedeemFundingTx}
                  placeholder={t('deposit.redeemFundingTxPh')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="redeem-funding-tx"
                />
                {redeemError ? <Text style={s.error} testID="redeem-error">{redeemError}</Text> : null}
                {redeemNotice ? <Text style={s.notice} testID="redeem-notice">{redeemNotice}</Text> : null}
                <TouchableOpacity
                  style={[s.btn, (redeeming || !bridge.apiUrl) && s.btnDisabled]}
                  onPress={() => void submitRedeem()}
                  disabled={redeeming || !bridge.apiUrl}
                  accessibilityRole="button"
                  testID="redeem-submit"
                >
                  <Text style={s.btnText}>
                    {redeeming ? t('deposit.redeemSigning') : t('deposit.redeemSubmit')}
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}

            <View style={s.card} testID="deposit-history">
              <Text style={s.cardTitle}>{t('deposit.history')}</Text>
              {history.length === 0 ? (
                <Text style={s.meta}>{t('eth.emptyDeposits')}</Text>
              ) : (
                history.map((d) => (
                  <TouchableOpacity
                    key={d.hash}
                    style={s.historyRow}
                    onPress={() => void Linking.openURL(`${network.explorer}/tx/${d.hash}`)}
                    accessibilityRole="link"
                    testID="deposit-history-row"
                  >
                    <View style={s.historyTop}>
                      <Text style={s.rowTitle}>+{d.amount} {coin}</Text>
                      <Text style={[s.status, d.status === 'credited' ? s.statusOk : d.status === 'failed' ? s.statusBad : null]}>
                        {t(`deposit.state_${d.status}`)}
                      </Text>
                    </View>
                    <Text style={s.meta}>{network.name}</Text>
                    <Text style={s.hash}>{t('deposit.txid')}: {shortAddress(d.hash)}</Text>
                  </TouchableOpacity>
                ))
              )}
            </View>
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

function InfoRow({ label, value, testID }: { label: string; value: string; testID?: string }) {
  return (
    <View style={s.infoRow} testID={testID}>
      <Text style={s.infoLabel}>{label}</Text>
      <Text style={s.infoValue} selectable>{value}</Text>
    </View>
  );
}

/** Coin badge in the asset list (exchange-style circular logo). */
function AssetBadge({ coin }: { coin: string }) {
  const colors: Record<string, string> = {
    USDT: '#26A17B', USDC: '#2775CA', BNB: '#F3BA2F', BTC: '#F7931A', SOL: '#9945FF',
  };
  return (
    <View style={[s.badge, { backgroundColor: colors[coin] ?? '#6B7280' }]}>
      <Text style={s.badgeText}>{(coin === 'USDT' ? '₮' : coin.slice(0, 2)).slice(0, 2)}</Text>
    </View>
  );
}

function Header({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <View style={s.header}>
      <TouchableOpacity onPress={onBack} style={s.backBtn} accessibilityRole="button" testID="deposit-back">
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
  card: { backgroundColor: theme.colors.groupped.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 12 },
  cardTitle: { fontSize: 13, fontWeight: '700', color: theme.colors.text.secondary, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, borderTopWidth: 1, borderTopColor: theme.colors.border },
  rowTitle: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary },
  meta: { fontSize: 12, color: theme.colors.text.secondary, marginTop: 4 },
  warn: { fontSize: 12, color: '#B45309', marginTop: 8 },
  error: { fontSize: 13, color: '#E5484D', marginBottom: 8 },
  notice: { fontSize: 13, color: '#1F9D55', marginBottom: 8 },
  chevron: { fontSize: 20, color: theme.colors.text.secondary, paddingHorizontal: 6 },
  btn: { marginTop: 10, backgroundColor: theme.colors.primary, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 14, alignItems: 'center' },
  btnDisabled: { opacity: 0.6 },
  btnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  btnSmall: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 10, marginTop: 8 },
  btnSmallText: { fontSize: 12, fontWeight: '600', color: theme.colors.text.primary },
  address: { fontFamily: MONO_FONT, fontSize: 12, color: theme.colors.text.primary, marginTop: 6 },
  input: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.groupped.background, color: theme.colors.text.primary, padding: 10, fontSize: 13, marginTop: 8 },
  qrBox: { alignItems: 'center', backgroundColor: '#FFFFFF', borderRadius: 10, padding: 12, marginVertical: 8 },
  memoBox: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, padding: 10, marginTop: 10 },
  label: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary },
  historyRow: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: theme.colors.border },
  historyTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  status: { fontSize: 12, fontWeight: '700', color: '#B45309' },
  statusOk: { color: '#1F9D55' },
  statusBad: { color: '#E5484D' },
  hash: { fontFamily: MONO_FONT, fontSize: 11, color: theme.colors.text.link, marginTop: 2 },
  infoList: { marginTop: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 6 },
  infoRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 4 },
  infoLabel: { fontSize: 12, color: theme.colors.text.secondary },
  infoValue: { fontSize: 12, fontWeight: '600', color: theme.colors.text.primary, flexShrink: 1, textAlign: 'right' },
  tabs: { flexDirection: 'row', borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, overflow: 'hidden', marginBottom: 6 },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 10 },
  tabOn: { backgroundColor: theme.colors.primary },
  tabText: { fontSize: 14, fontWeight: '700', color: theme.colors.text.primary },
  tabTextOn: { color: '#FFFFFF' },
  fiatLink: { alignSelf: 'flex-end', paddingVertical: 4, marginBottom: 8 },
  link: { fontSize: 12, fontWeight: '600', color: theme.colors.text.link },
  badge: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
}));
