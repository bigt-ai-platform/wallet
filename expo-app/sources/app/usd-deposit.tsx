import * as React from 'react';
import {
  ActivityIndicator, AppState, Platform, ScrollView, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native-unistyles';
import { useWallet } from '@/state/wallet';
import { MONO_FONT } from '@/constants/fonts';
import { USD, formatExternalAmount, parseExternalAmount } from '@/lib/externalAssets';
import { grossUpChargeRaw } from '@/lib/paymentFees';
import {
  createDepositIntent,
  createPaymentIntent,
  getDepositMethods,
  getPaymentIntent,
  IssuerHttpError,
  type DepositIntent,
  type DepositMethod,
  type PaymentIntent,
} from '@/services/ethBridge';
import {
  clearPendingUsdPayment, loadPendingUsdPayment, savePendingUsdPayment,
} from '@/services/usdPaymentPending';

/**
 * USD on-ramp: bank wire or Stripe hosted checkout (card / Google Pay / Stripe).
 *
 * The wallet never sees card data or a provider secret. For instant methods it
 * opens the issuer-created hosted checkout and polls the issuer's intent; the
 * provider webhook + issuer re-fetch is what actually credits the balance.
 */

const METHOD_KEY: Record<string, string> = {
  bank: 'method_bank',
  card: 'method_card',
  google_pay: 'method_google_pay',
  stripe: 'method_stripe',
};

const PENDING: PaymentIntent['status'][] = ['created', 'requires_action', 'processing'];

export default function UsdDepositScreen() {
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const { publicInfo } = useWallet();
  const locale = i18n.language || 'en';
  const account = publicInfo?.address ?? '';

  const [methods, setMethods] = React.useState<DepositMethod[]>([]);
  const [selected, setSelected] = React.useState<DepositMethod | null>(null);
  const [amount, setAmount] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [copied, setCopied] = React.useState(false);
  const [bank, setBank] = React.useState<DepositIntent | null>(null);
  const [intent, setIntent] = React.useState<PaymentIntent | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    setError('');
    void (async () => {
      try {
        const list = await getDepositMethods('usd', account);
        if (cancelled) return;
        const visible = list.filter((entry) => entry.method !== 'apple_pay');
        setMethods(visible);
        setSelected((current) => current ?? visible[0] ?? null);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
  }, [account]);

  // Hosted checkout returns to a fresh page on the web (and a reload loses all
  // component state). Restore the intent id remembered before leaving, then
  // re-read the issuer record; never treat the return URL as proof of payment.
  React.useEffect(() => {
    if (!account) return undefined;
    const saved = loadPendingUsdPayment();
    if (!saved) return undefined;
    if (saved.account !== account) {
      clearPendingUsdPayment(saved.intentId);
      return undefined;
    }
    let cancelled = false;
    void (async () => {
      try {
        const next = await getPaymentIntent(saved.intentId);
        if (cancelled) return;
        if (next.account !== account) {
          clearPendingUsdPayment(saved.intentId);
          return;
        }
        setIntent(next);
        setBank(null);
        if (!PENDING.includes(next.status)) clearPendingUsdPayment(saved.intentId);
      } catch (e) {
        if (cancelled) return;
        // A revoked/expired intent can never resolve; a transient issuer
        // outage keeps the id for the next mount.
        if (e instanceof IssuerHttpError && e.status === 404) {
          clearPendingUsdPayment(saved.intentId);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [account]);

  // Poll a hosted checkout until the issuer reports a terminal state. The
  // provider webhook does the credit; this only updates the screen.
  React.useEffect(() => {
    if (!intent || !PENDING.includes(intent.status)) return undefined;
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await getPaymentIntent(intent.intentId);
        if (cancelled) return;
        setIntent(next);
        if (!PENDING.includes(next.status)) clearPendingUsdPayment(next.intentId);
      } catch {
        /* keep the last known state; the user can reopen checkout */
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
  }, [intent?.intentId, intent?.status]);

  const amountRaw = React.useMemo(() => {
    if (!amount.trim()) return null;
    try {
      const parsed = parseExternalAmount(amount, USD);
      return parsed > 0n ? parsed : null;
    } catch {
      return null;
    }
  }, [amount]);

  const preview = React.useMemo(() => {
    if (!selected || !amountRaw) return null;
    const fee = (amountRaw * BigInt(selected.feeBps)) / 10_000n;
    let charge: bigint;
    try {
      charge = grossUpChargeRaw(
        amountRaw,
        selected.providerFeeBps,
        BigInt(selected.providerFeeFixedRaw),
      );
    } catch {
      return null;
    }
    return { fee, providerFee: charge - amountRaw, charge, net: amountRaw - fee };
  }, [selected, amountRaw]);

  const openCheckout = async (url: string) => {
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    await WebBrowser.openBrowserAsync(url);
  };

  const start = async () => {
    if (!account) { setError(t('extAsset.errAccount')); return; }
    if (!selected) { setError(t('extAsset.errAsset')); return; }
    setBusy(true);
    setError('');
    setNotice('');
    setCopied(false);
    try {
      if (selected.method === 'bank') {
        const created = await createDepositIntent('usd', account);
        clearPendingUsdPayment();
        setBank(created);
        setIntent(null);
        return;
      }
      if (!amountRaw || !/^\d+(?:\.\d{1,2})?$/.test(amount.trim())) {
        setError(t('extAsset.errAmount'));
        return;
      }
      const min = BigInt(selected.minRaw);
      const max = BigInt(selected.maxRaw);
      if (amountRaw < min || amountRaw > max) {
        setError(t('extAsset.errAmount'));
        return;
      }
      const created = await createPaymentIntent({
        assetId: 'usd',
        account,
        amount,
        method: selected.method,
      });
      if (PENDING.includes(created.status)) {
        savePendingUsdPayment({ intentId: created.intentId, account });
      } else {
        clearPendingUsdPayment();
      }
      setIntent(created);
      setBank(null);
      if (created.checkoutUrl) await openCheckout(created.checkoutUrl);
    } catch (e) {
      setError(t('extAsset.failed', { e: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (value: string) => {
    await Clipboard.setStringAsync(value);
    setCopied(true);
  };

  const methodLabel = (method: string) =>
    t(`extAsset.${METHOD_KEY[method] ?? 'method_card'}`);

  return (
    <View style={s.container} testID="usd-deposit">
      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} accessibilityRole="button" accessibilityLabel={t('common.back')}>
          <Text style={s.backText}>‹</Text>
        </TouchableOpacity>
        <Text style={s.pageTitle}>{t('extAsset.instantTitle')}</Text>
      </View>

      <ScrollView contentContainerStyle={s.content}>
        {!!error && <Text style={s.error}>{error}</Text>}
        {!!notice && <Text style={s.notice}>{notice}</Text>}

        <View style={s.card}>
          <Text style={s.cardTitle}>{t('extAsset.depositTitle', { symbol: 'USD' })}</Text>
          <Text style={s.meta}>{t('extAsset.subtitle')}</Text>

          <Text style={s.label}>{t('extAsset.instantTitle')}</Text>
          <View style={s.chips}>
            {methods.map((entry) => {
              const active = selected?.method === entry.method;
              return (
                <TouchableOpacity
                  key={entry.method}
                  style={[s.chip, active && s.chipActive]}
                  onPress={() => { setSelected(entry); setError(''); }}
                  testID={`usd-method-${entry.method}`}
                >
                  <Text style={[s.chipText, active && s.chipTextActive]}>
                    {methodLabel(entry.method)}{entry.instant ? ` · ${t('extAsset.instantBadge')}` : ''}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text style={s.label}>{t('eth.amount', { symbol: 'USD' })}</Text>
          <TextInput
            style={s.input}
            value={amount}
            onChangeText={setAmount}
            placeholder="100.00"
            placeholderTextColor="#8A8A8E"
            keyboardType="decimal-pad"
            testID="usd-amount"
          />

          {!!preview && selected && selected.method !== 'bank' && (
            <View style={s.preview}>
              <Text style={s.meta}>{t('extAsset.fee')}: {formatExternalAmount(preview.fee, USD, locale)} USD</Text>
              <Text style={s.meta} testID="usd-provider-fee">{t('extAsset.providerFee')}: {formatExternalAmount(preview.providerFee, USD, locale)} USD</Text>
              <Text style={s.meta} testID="usd-charge-total">{t('extAsset.total')}: {formatExternalAmount(preview.charge, USD, locale)} USD</Text>
              <Text style={s.previewNet}>{t('extAsset.net')}: {formatExternalAmount(preview.net, USD, locale)} USD</Text>
            </View>
          )}

          <TouchableOpacity
            style={[s.btn, busy && s.btnDisabled]}
            disabled={busy}
            onPress={() => void start()}
            testID="usd-continue"
          >
            {busy ? <ActivityIndicator color="#FFFFFF" /> : <Text style={s.btnText}>{t('extAsset.continue')}</Text>}
          </TouchableOpacity>
        </View>

        {!!bank && (
          <View style={s.card} testID="usd-bank">
            <Text style={s.cardTitle}>{t('extAsset.method_bank')}</Text>
            <Text style={s.meta}>{bank.instructions ?? t('extAsset.depositUnavailable')}</Text>
            <Text style={s.label}>{t('extAsset.depositRef')}</Text>
            <View style={s.refRow}>
              <Text style={s.reference} testID="usd-bank-reference">{bank.reference}</Text>
              <TouchableOpacity style={s.refCopy} onPress={() => void copy(bank.reference)}>
                <Text style={s.link}>{copied ? t('extAsset.copied') : t('extAsset.copyRef')}</Text>
              </TouchableOpacity>
            </View>
            <Text style={s.meta}>{t('extAsset.depositRefHint')}</Text>
          </View>
        )}

        {!!intent && (
          <View style={s.card} testID="usd-intent">
            <Text style={s.cardTitle}>{methodLabel(intent.method)}</Text>
            <Text style={s.meta}>
              {intent.status === 'succeeded'
                ? t('extAsset.succeeded')
                : intent.status === 'failed' || intent.status === 'disputed'
                  || intent.status === 'refunded' || intent.status === 'expired'
                  ? t('extAsset.status_failed')
                  : t('extAsset.waiting')}
            </Text>
            <Text style={s.meta}>{t('extAsset.fee')}: {formatExternalAmount(intent.feeRaw, USD, locale)} USD</Text>
            <Text style={s.meta} testID="usd-intent-provider-fee">{t('extAsset.providerFee')}: {formatExternalAmount(intent.providerFeeRaw ?? '0', USD, locale)} USD</Text>
            <Text style={s.meta} testID="usd-intent-total">{t('extAsset.total')}: {formatExternalAmount(intent.chargeRaw ?? intent.amountRaw, USD, locale)} USD</Text>
            <Text style={s.previewNet}>{t('extAsset.net')}: {formatExternalAmount(intent.netRaw, USD, locale)} USD</Text>
            {!!intent.checkoutUrl && PENDING.includes(intent.status) && (
              <TouchableOpacity style={s.btn} onPress={() => void openCheckout(intent.checkoutUrl as string)} testID="usd-reopen">
                <Text style={s.btnText}>{t('extAsset.continue')}</Text>
              </TouchableOpacity>
            )}
            {!!intent.operationId && (
              <Text style={s.hash}>{intent.operationId}</Text>
            )}
            {!!intent.error && <Text style={s.meta}>{intent.error}</Text>}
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
  content: { padding: 16, paddingTop: 4 },
  card: { backgroundColor: theme.colors.groupped.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, padding: 14, marginBottom: 12 },
  cardTitle: { fontSize: 13, fontWeight: '700', color: theme.colors.text.secondary, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 },
  meta: { fontSize: 12, color: theme.colors.text.secondary, marginTop: 4, lineHeight: 18 },
  label: { fontSize: 12, fontWeight: '600', color: theme.colors.text.secondary, marginTop: 10 },
  input: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.groupped.background, color: theme.colors.text.primary, padding: 10, fontSize: 15, marginTop: 6 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
  chip: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 999, paddingVertical: 6, paddingHorizontal: 10 },
  chipActive: { borderColor: theme.colors.primary, backgroundColor: theme.colors.primarySoft },
  chipText: { fontSize: 12, color: theme.colors.text.secondary },
  chipTextActive: { color: theme.colors.primary, fontWeight: '700' },
  preview: { marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: theme.colors.groupped.background },
  previewNet: { fontSize: 15, fontWeight: '700', color: theme.colors.text.primary, marginTop: 4 },
  btn: { marginTop: 12, backgroundColor: theme.colors.primary, borderRadius: 8, paddingVertical: 11, paddingHorizontal: 14, alignItems: 'center' },
  btnDisabled: { opacity: 0.6 },
  btnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  refRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 6 },
  reference: { fontFamily: MONO_FONT, fontSize: 16, fontWeight: '700', color: theme.colors.text.primary, flexShrink: 1 },
  refCopy: { paddingVertical: 6, paddingHorizontal: 10, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8 },
  link: { fontSize: 13, color: theme.colors.text.link, fontWeight: '600' },
  hash: { fontFamily: MONO_FONT, fontSize: 11, color: theme.colors.text.link, marginTop: 6 },
  error: { fontSize: 13, color: '#E5484D', marginBottom: 8 },
  notice: { fontSize: 13, color: '#1F9D55', marginBottom: 8 },
}));
