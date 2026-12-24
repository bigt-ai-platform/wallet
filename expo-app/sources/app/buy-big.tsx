import * as React from 'react';
import {
  ActivityIndicator, AppState, Platform, ScrollView, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native-unistyles';
import { useWallet } from '@/state/wallet';
import WalletUnlock from '@/components/WalletUnlock';
import { ethereumKey } from '@/lib/walletKeys';
import { formatUnits } from '@/lib/eth/units';
import {
  bigBuyAmountError,
  bigBuyChargeRaw,
  canReopenBigBuyCheckout,
  isPendingBigBuy,
  parseBigBuyCny,
  quoteBigBuyBigRaw,
  type BigBuyConfig,
  type BigBuyOrder,
} from '@/lib/bigBuy';
import {
  createBigBuyOrder,
  getBigBuyConfig,
  getBigBuyOrder,
} from '@/services/bigBuy';
import {
  clearPendingBigBuy,
  loadPendingBigBuy,
  savePendingBigBuy,
} from '@/services/bigBuyPending';
import { l1AccountFromEcKey } from '@/services/redeemIntent';
import { httpService } from '@/services/http';
import { IssuerHttpError } from '@/services/ethBridge';
import { IS_DEV } from '@/constants/app';
import { MONO_FONT } from '@/constants/fonts';

/**
 * Direct BIG purchase: pay CNY with WeChat Pay through Stripe Checkout, and the
 * issuer's settlement worker sends native BIG to this wallet automatically once
 * Stripe confirms the capture.
 *
 * The buyer's delivery account is the EC key's base58 L1 address: the issuer
 * proves the L1 payout from the address-indexed history, which a PQ address
 * envelope cannot expose. The screen never signs a payment here (Stripe hosts
 * the checkout) and never treats the return URL as proof; it polls the issuer's
 * order record instead.
 */
export default function BuyBigScreen() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const locale = i18n.language || 'en';
  const { isUnlocked, publicInfo, getUnlockedWallet } = useWallet();
  const wallet = getUnlockedWallet();

  const l1Network = IS_DEV || httpService.getUseTestnet() ? 'Test' : 'Mainnet';
  const account = React.useMemo(() => {
    const key = wallet ? ethereumKey(wallet) : null;
    if (!key) return '';
    try {
      return l1AccountFromEcKey(key, l1Network);
    } catch {
      return '';
    }
  }, [wallet, l1Network]);

  const [config, setConfig] = React.useState<BigBuyConfig | null>(null);
  const [loadingConfig, setLoadingConfig] = React.useState(true);
  const [configError, setConfigError] = React.useState('');
  const [amount, setAmount] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [order, setOrder] = React.useState<BigBuyOrder | null>(null);
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  const idempotencyKey = React.useRef('');
  const completedNotice = React.useRef('');

  const loadConfig = React.useCallback(async () => {
    setLoadingConfig(true);
    setConfigError('');
    try {
      const next = await getBigBuyConfig();
      setConfig(next);
    } catch (e) {
      setConfig(null);
      setConfigError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  React.useEffect(() => { void loadConfig(); }, [loadConfig]);

  // A new amount is a new server order; do not reuse the previous retry key.
  React.useEffect(() => { idempotencyKey.current = ''; }, [amount]);

  // Hosted checkout returns through the issuer URL, which reloads the page on
  // the web. Restore the remembered order id and re-read the issuer record.
  React.useEffect(() => {
    if (!account) return undefined;
    const saved = loadPendingBigBuy();
    if (!saved) return undefined;
    if (saved.account !== account) {
      clearPendingBigBuy(saved.orderId);
      return undefined;
    }
    let cancelled = false;
    void (async () => {
      try {
        const next = await getBigBuyOrder(saved.orderId, account);
        if (cancelled) return;
        if (next.account !== account) {
          clearPendingBigBuy(saved.orderId);
          return;
        }
        setOrder(next);
        if (!isPendingBigBuy(next.status)) clearPendingBigBuy(saved.orderId);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof IssuerHttpError && e.status === 404) {
          clearPendingBigBuy(saved.orderId);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [account]);

  // Poll the issuer until the order is terminal (or the standalone screen is
  // reopened after Stripe). The Stripe webhook writes the payment; the issuer
  // worker confirms the L1 payout before the status becomes `completed`.
  React.useEffect(() => {
    if (!order || !account || !isPendingBigBuy(order.status)) return undefined;
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await getBigBuyOrder(order.orderId, account);
        if (cancelled) return;
        setOrder(next);
        if (!isPendingBigBuy(next.status)) clearPendingBigBuy(next.orderId);
      } catch {
        /* keep the last known state; the user can tap Refresh status */
      }
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, 3000);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void tick();
    });
    return () => {
      cancelled = true;
      clearInterval(timer);
      subscription.remove();
    };
  }, [order?.orderId, order?.status, account]);

  React.useEffect(() => {
    if (!order) return;
    if (order.status === 'completed' && completedNotice.current !== order.orderId) {
      completedNotice.current = order.orderId;
      setNotice(t('bigBuy.completed'));
    }
  }, [order, t]);

  const amountRaw = React.useMemo(() => parseBigBuyCny(amount), [amount]);
  const bigRaw = React.useMemo(
    () => (config && amountRaw ? quoteBigBuyBigRaw(amountRaw, config.priceRawPerBig) : null),
    [config, amountRaw],
  );
  const amountError = React.useMemo(
    () => (config ? bigBuyAmountError(amountRaw, config) : 'invalid'),
    [config, amountRaw],
  );
  const chargeRaw = React.useMemo(() => {
    if (!config || !amountRaw) return null;
    try {
      return bigBuyChargeRaw(amountRaw, config);
    } catch {
      return null;
    }
  }, [config, amountRaw]);

  const openCheckout = async (url: string) => {
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    await WebBrowser.openBrowserAsync(url);
  };

  const refreshOrder = async () => {
    if (!order || !account) return;
    setError('');
    try {
      const next = await getBigBuyOrder(order.orderId, account);
      setOrder(next);
      if (!isPendingBigBuy(next.status)) clearPendingBigBuy(next.orderId);
    } catch (e) {
      setError(t('bigBuy.errLoad', { e: e instanceof Error ? e.message : String(e) }));
    }
  };

  const start = async () => {
    setError('');
    setNotice('');
    if (!account) {
      setError(t(isUnlocked ? 'bigBuy.err_ec' : 'bigBuy.err_unlock'));
      return;
    }
    if (!config || !config.enabled || !config.ready) {
      setError(t('bigBuy.unavailable'));
      return;
    }
    if (amountError) {
      setError(t(`bigBuy.err_${amountError}`));
      return;
    }
    if (!idempotencyKey.current) {
      idempotencyKey.current = `bigbuy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }
    setBusy(true);
    try {
      const created = await createBigBuyOrder({
        account,
        amount: amount.trim(),
        idempotencyKey: idempotencyKey.current,
      });
      idempotencyKey.current = '';
      setOrder(created);
      if (isPendingBigBuy(created.status)) {
        savePendingBigBuy({ orderId: created.orderId, account });
      } else {
        clearPendingBigBuy();
      }
      if (created.checkoutUrl && canReopenBigBuyCheckout(created.status)) {
        await openCheckout(created.checkoutUrl);
      }
    } catch (e) {
      // A 502 means the issuer saved a failed attempt before Stripe returned;
      // keeping its idempotency key would replay that failure on every retry.
      // Other failures keep the key so a timeout cannot create a second order.
      if (e instanceof IssuerHttpError && e.status === 502) idempotencyKey.current = '';
      setError(t('bigBuy.errCreate', { e: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };

  const disabled = busy || loadingConfig || !config || !config.enabled || !config.ready
    || !account || amountError !== null;
  const showUnlock = !isUnlocked;
  const showEcMissing = isUnlocked && !!publicInfo && !account;

  return (
    <View style={s.container} testID="buy-big-screen">
      <View style={s.header}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={s.backBtn}
          accessibilityRole="button"
          accessibilityLabel={t('common.back')}
        >
          <Text style={s.backText}>‹</Text>
        </TouchableOpacity>
        <Text style={s.pageTitle}>{t('bigBuy.title')}</Text>
      </View>

      <ScrollView contentContainerStyle={s.content}>
        {!!error && <Text style={s.error} testID="buy-big-error">{error}</Text>}
        {!!notice && <Text style={s.notice} testID="buy-big-notice">{notice}</Text>}

        {showUnlock ? (
          <View style={s.card}>
            <WalletUnlock
              fullScreen={false}
              subtitle={t('bigBuy.err_unlock')}
              testID="buy-big-unlock"
            />
          </View>
        ) : showEcMissing ? (
          <View style={s.card} testID="buy-big-ec-error">
            <Text style={s.error}>{t('bigBuy.err_ec')}</Text>
            <TouchableOpacity
              style={s.btn}
              onPress={() => router.push('/home/keys' as never)}
              testID="buy-big-open-keys"
            >
              <Text style={s.btnText}>{t('bigBuy.openKeys')}</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {loadingConfig ? (
          <View style={s.card}><ActivityIndicator /></View>
        ) : !config ? (
          <View style={s.card} testID="buy-big-config-error">
            <Text style={s.error}>{t('bigBuy.unavailable')}</Text>
            {!!configError && <Text style={s.meta}>{configError}</Text>}
            <TouchableOpacity style={s.btn} onPress={() => void loadConfig()} testID="buy-big-config-retry">
              <Text style={s.btnText}>{t('bigBuy.retry')}</Text>
            </TouchableOpacity>
          </View>
        ) : !config.enabled || !config.ready ? (
          <View style={s.card} testID="buy-big-unavailable">
            <Text style={s.error}>{t('bigBuy.unavailable')}</Text>
            {!!config.reason && (
              <Text style={s.meta} testID="buy-big-reason">{config.reason}</Text>
            )}
            <TouchableOpacity style={s.btn} onPress={() => void loadConfig()} testID="buy-big-config-retry">
              <Text style={s.btnText}>{t('bigBuy.retry')}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={s.card}>
            <Text style={s.cardTitle}>{t('bigBuy.title')}</Text>
            <Text style={s.meta}>{t('bigBuy.subtitle')}</Text>
            <Text style={s.meta} testID="buy-big-price">
              {t('bigBuy.price', { price: formatUnits(config.priceRawPerBig, 6, locale) })}
            </Text>
            <Text style={s.meta} testID="buy-big-limits">
              {t('bigBuy.limits', {
                min: formatUnits(config.minRaw, 6, locale),
                max: formatUnits(config.maxRaw, 6, locale),
              })}
            </Text>

            <Text style={s.label}>{t('bigBuy.amount')}</Text>
            <TextInput
              style={s.input}
              value={amount}
              onChangeText={setAmount}
              placeholder={t('bigBuy.amountPh')}
              placeholderTextColor="#8A8A8E"
              keyboardType="decimal-pad"
              testID="buy-big-amount"
              accessibilityLabel="buy-big-amount"
            />
            {!!bigRaw && (
              <Text style={s.previewNet} testID="buy-big-receive">
                {t('bigBuy.youReceive', { amount: formatUnits(bigRaw, 6, locale) })}
              </Text>
            )}
            {!!chargeRaw && amountRaw && (
              <Text style={s.meta} testID="buy-big-fee">
                {t('bigBuy.fee')}: {formatUnits(chargeRaw - amountRaw, 6, locale)} CNY
              </Text>
            )}
            {!!chargeRaw && (
              <Text style={s.meta} testID="buy-big-total">
                {t('bigBuy.total')}: {formatUnits(chargeRaw, 6, locale)} CNY
              </Text>
            )}
            {!!account && (
              <Text style={s.meta} testID="buy-big-account">
                {t('bigBuy.payoutAccount', { account })}
              </Text>
            )}
            <Text style={s.meta}>{t('bigBuy.wechatNote')}</Text>

            <TouchableOpacity
              style={[s.btn, disabled && s.btnDisabled]}
              disabled={disabled}
              onPress={() => void start()}
              testID="buy-big-submit"
              accessibilityRole="button"
              accessibilityState={{ disabled }}
            >
              {busy ? <ActivityIndicator color="#FFFFFF" /> : <Text style={s.btnText}>{t('bigBuy.continue')}</Text>}
            </TouchableOpacity>
          </View>
        )}

        {!!order && (
          <View style={s.card} testID="buy-big-order">
            <Text style={s.cardTitle}>{t('bigBuy.orderTitle')}</Text>
            <Text style={s.previewNet} testID="buy-big-order-status">
              {t(`bigBuy.status_${order.status}`)}
            </Text>
            <Text style={s.meta}>
              {t('bigBuy.orderAmount', {
                amount: formatUnits(order.amountRaw, 6, locale),
                big: formatUnits(order.bigAmountRaw, 6, locale),
              })}
            </Text>
            {order.feeRaw > 0n && (
              <Text style={s.meta} testID="buy-big-order-fee">
                {t('bigBuy.fee')}: {formatUnits(order.feeRaw, 6, locale)} CNY
              </Text>
            )}
            <Text style={s.meta} testID="buy-big-order-total">
              {t('bigBuy.total')}: {formatUnits(order.chargeRaw, 6, locale)} CNY
            </Text>
            <Text style={s.hash}>{order.orderId}</Text>
            {!!order.error && <Text style={s.meta}>{order.error}</Text>}
            {order.status === 'paid' && (
              <Text style={s.meta}>{t('bigBuy.paid')}</Text>
            )}
            {order.status === 'failed' && (
              <Text style={s.meta}>{t('bigBuy.failed')}</Text>
            )}
            {!!order.payoutTxHash && (
              <Text selectable style={s.hash} testID="buy-big-payout-tx">{order.payoutTxHash}</Text>
            )}
            {!!order.checkoutUrl && canReopenBigBuyCheckout(order.status) && (
              <TouchableOpacity
                style={s.btn}
                onPress={() => void openCheckout(order.checkoutUrl as string)}
                testID="buy-big-checkout"
              >
                <Text style={s.btnText}>{t('bigBuy.reopen')}</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={s.secondaryBtn}
              onPress={() => void refreshOrder()}
              testID="buy-big-refresh"
            >
              <Text style={s.secondaryBtnText}>{t('bigBuy.refresh')}</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.groupped.background },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 14 },
  backBtn: { padding: 4 },
  backText: { fontSize: 22, color: theme.colors.text.link, fontWeight: '700' },
  pageTitle: { fontSize: 20, fontWeight: '700', color: theme.colors.text.primary },
  content: { padding: 16, paddingTop: 4, paddingBottom: 48 },
  card: {
    backgroundColor: theme.colors.groupped.surface,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 14,
    marginBottom: 12,
  },
  cardTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: theme.colors.text.secondary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 8,
  },
  meta: { fontSize: 12, color: theme.colors.text.secondary, marginTop: 4, lineHeight: 18 },
  label: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary, marginTop: 10 },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    backgroundColor: theme.colors.groupped.background,
    color: theme.colors.text.primary,
    padding: 10,
    fontSize: 15,
    marginTop: 6,
  },
  previewNet: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary, marginTop: 6 },
  btn: {
    marginTop: 12,
    backgroundColor: theme.colors.primary,
    borderRadius: 8,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  btnDisabled: { opacity: 0.6 },
  btnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  secondaryBtn: {
    marginTop: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  secondaryBtnText: { color: theme.colors.text.primary, fontSize: 13, fontWeight: '600' },
  hash: { fontFamily: MONO_FONT, fontSize: 11, color: theme.colors.text.link, marginTop: 6 },
  error: { fontSize: 13, color: '#E5484D', marginBottom: 8 },
  notice: { fontSize: 13, color: '#1F9D55', marginBottom: 8 },
}));
