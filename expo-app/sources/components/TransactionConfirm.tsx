import * as React from 'react';
import { ActivityIndicator, Modal, Text, TouchableOpacity, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useTranslation } from 'react-i18next';
import { useWallet } from '@/state/wallet';
import PasswordInput from '@/components/PasswordInput';
import { confirmWithDeviceUnlock, isDeviceUnlockSupported } from '@/services/deviceAuth';
import { confirmWithPlatformAuthenticator } from '@/services/webAuthn';
import { E2E_AUTOCONFIRM } from '@/constants/app';

/**
 * Confirmation gate for important transactions (pay / buy / sell).
 *
 * Every path first shows the transaction details (destination, network, amount
 * and fee as supplied by the caller) and requires an explicit Continue. The
 * device unlock / WebAuthn prompt authenticates the person; a wallet with no
 * password still gets the review step, so an unavailable authenticator can
 * never turn an unreviewed amount into an approval. When no authenticator is
 * available an encrypted wallet falls back to re-entering its password.
 */
export interface TransactionConfirmOptions {
  /** short headline, defaults to the standard "Confirm Transaction" */
  title?: string;
  /** action line, e.g. "Sell 10 BIG" */
  subtitle?: string;
  /** extra context shown by the native prompt and the review sheet */
  reason?: string;
}

type ConfirmFn = (opts?: TransactionConfirmOptions) => Promise<boolean>;
type Phase = 'review' | 'auth' | 'password';

const Ctx = React.createContext<ConfirmFn>(async () => true);

/** Await this before signing an important transaction; false = user declined. */
export function useTransactionConfirm(): ConfirmFn {
  return React.useContext(Ctx);
}

interface Pending extends TransactionConfirmOptions {
  resolve: (ok: boolean) => void;
  /** Wallet identity the request was opened for. */
  walletAddress: string;
  /** True when approval must keep the wallet password it started with. */
  encrypted: boolean;
}

export function TransactionConfirmProvider({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const { getPassword, getUnlockedWallet, isUnlocked, publicInfo } = useWallet();
  const [pending, setPending] = React.useState<Pending | null>(null);
  const [phase, setPhase] = React.useState<Phase>('review');
  const [pwd, setPwd] = React.useState('');
  const [wrong, setWrong] = React.useState(false);

  /**
   * Settle exactly the request the caller started. A late authenticator result
   * after the sheet was cancelled (or replaced by another request) is ignored,
   * so it can never approve whatever happens to be pending at that moment.
   */
  const settle = React.useCallback((target: Pending, ok: boolean) => {
    setPending((current) => {
      if (current !== target) return current;
      target.resolve(ok);
      return null;
    });
    setPwd('');
    setWrong(false);
    setPhase('review');
  }, []);

  /** An approval is valid only for the same unlocked wallet that opened it. */
  const stillBound = React.useCallback((target: Pending): boolean => {
    if (!getUnlockedWallet()) return false;
    if (target.walletAddress && publicInfo?.address !== target.walletAddress) return false;
    // A plain wallet has no password (and stays unlocked). An encrypted wallet
    // must still hold the password it had when the request opened: locking it
    // clears that password, and must cancel rather than degrade to "plain".
    if (target.encrypted && !getPassword()) return false;
    return true;
  }, [getPassword, getUnlockedWallet, publicInfo?.address]);

  // Locking the wallet, deleting/replacing it, or clearing the password while a
  // request is pending cancels that request. The provider may still render the
  // old closure (e.g. deposit keeps its signing key), so this is the boundary.
  React.useEffect(() => {
    if (!pending) return;
    if (!isUnlocked || !stillBound(pending)) settle(pending, false);
  }, [pending, isUnlocked, publicInfo?.address, settle, stillBound]);

  const confirm = React.useCallback<ConfirmFn>(
    async (opts) => {
      const title = opts?.title ?? t('transaction.confirmTitle');
      // e2e builds auto-approve so the specs can drive the transaction flows.
      // Release exports force this flag off (deploy/tag.sh, webapp.sh --release).
      if (E2E_AUTOCONFIRM) return true;
      return await new Promise<boolean>((resolve) => {
        setPwd('');
        setWrong(false);
        setPhase('review');
        setPending({
          ...opts,
          title,
          resolve,
          walletAddress: publicInfo?.address ?? '',
          encrypted: !!getPassword(),
        });
      });
    },
    [t, publicInfo?.address, getPassword],
  );

  /** Review accepted: authenticate, or fall back to the wallet password. */
  const continueFromReview = async () => {
    const current = pending;
    if (!current) return;
    if (!stillBound(current)) {
      settle(current, false);
      return;
    }
    // A plain (unencrypted) wallet has no password to re-check, but it should
    // still use the OS/WebAuthn gesture when the device offers one.
    if (!current.encrypted) {
      setPhase('auth');
      try {
        const res = isDeviceUnlockSupported()
          ? await confirmWithDeviceUnlock({
            title: current.title,
            subtitle: current.subtitle,
            reason: current.reason,
          })
          : await confirmWithPlatformAuthenticator();
        // The sheet may have been cancelled, the wallet locked or another
        // request opened while the prompt was up: only the same bound request
        // may be approved.
        if (!stillBound(current)) { settle(current, false); return; }
        if (res === 'denied') { settle(current, false); return; }
        // 'unavailable' means this device has no authenticator; the explicit
        // review above is still the approval boundary for a plain wallet.
        settle(current, true);
      } catch {
        if (stillBound(current)) settle(current, true);
        else settle(current, false);
      }
      return;
    }
    setPhase('auth');
    try {
      const res = isDeviceUnlockSupported()
        ? await confirmWithDeviceUnlock({
          title: current.title,
          subtitle: current.subtitle,
          reason: current.reason,
        })
        : await confirmWithPlatformAuthenticator();
      if (!stillBound(current)) { settle(current, false); return; }
      if (res === 'ok') { settle(current, true); return; }
      if (res === 'denied') { settle(current, false); return; }
      // unavailable (no plugin / no credential / no platform authenticator):
      // the encrypted wallet can still approve by re-entering its password.
      setPhase('password');
    } catch {
      if (stillBound(current)) setPhase('password');
      else settle(current, false);
    }
  };

  const submit = () => {
    const current = pending;
    if (!current) return;
    if (!stillBound(current)) { settle(current, false); return; }
    if (pwd && pwd === getPassword()) settle(current, true);
    else setWrong(true);
  };

  return (
    <Ctx.Provider value={confirm}>
      {children}
      <Modal visible={!!pending} transparent animationType="fade" onRequestClose={() => { if (pending) settle(pending, false); }}>
        <View style={s.overlay}>
          <View style={s.sheet} testID="confirm-transaction">
            <Text style={s.title}>{pending?.title}</Text>
            {pending?.subtitle ? <Text style={s.subtitle}>{pending.subtitle}</Text> : null}
            {pending?.reason && pending.reason !== pending.subtitle ? (
              <Text style={s.reason} testID="confirm-details">{pending.reason}</Text>
            ) : null}
            {phase === 'review' ? (
              <>
                <View style={s.row}>
                  <TouchableOpacity style={[s.btn, s.cancel]} onPress={() => { if (pending) settle(pending, false); }} testID="confirm-cancel">
                    <Text style={s.cancelText}>{t('common.cancel')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[s.btn, s.ok]} onPress={() => void continueFromReview()} testID="confirm-continue">
                    <Text style={s.okText}>{t('common.ok')}</Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : phase === 'auth' ? (
              <View style={s.authBox} testID="confirm-authenticating">
                <ActivityIndicator />
                <TouchableOpacity style={[s.btn, s.cancel, s.authCancel]} onPress={() => { if (pending) settle(pending, false); }} testID="confirm-cancel">
                  <Text style={s.cancelText}>{t('common.cancel')}</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <>
                <PasswordInput
                  containerStyle={s.input}
                  inputStyle={s.inputText}
                  value={pwd}
                  onChangeText={(v) => {
                    setPwd(v);
                    setWrong(false);
                  }}
                  placeholder={t('wallet.passwordPlaceholder')}
                  placeholderTextColor={theme.colors.text.secondary}
                  autoFocus
                  onSubmitEditing={submit}
                  testID="confirm-password"
                  toggleTestID="confirm-password-toggle"
                />
                {wrong ? <Text style={s.error}>{t('wallet.wrongPassword')}</Text> : null}
                <View style={s.row}>
                  <TouchableOpacity style={[s.btn, s.cancel]} onPress={() => { if (pending) settle(pending, false); }} testID="confirm-cancel">
                    <Text style={s.cancelText}>{t('common.cancel')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[s.btn, s.ok]} onPress={submit} testID="confirm-ok">
                    <Text style={s.okText}>{t('common.ok')}</Text>
                  </TouchableOpacity>
                </View>
              </>
            )}
          </View>
        </View>
      </Modal>
    </Ctx.Provider>
  );
}

const s = StyleSheet.create((theme) => ({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  sheet: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: theme.colors.groupped.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 18,
  },
  title: { fontSize: 17, fontWeight: '700', color: theme.colors.text.primary },
  subtitle: { fontSize: 13, color: theme.colors.text.secondary, marginTop: 4 },
  reason: { fontSize: 13, color: theme.colors.text.primary, marginTop: 10, lineHeight: 19 },
  authBox: { marginTop: 14, gap: 12 },
  authCancel: { flex: 0, paddingHorizontal: 16 },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    backgroundColor: theme.colors.groupped.background,
    padding: 12,
    marginTop: 14,
  },
  inputText: {
    color: theme.colors.text.primary,
    fontSize: 15,
  },
  error: { color: theme.colors.error, fontSize: 12, marginTop: 8 },
  row: { flexDirection: 'row', gap: 10, marginTop: 16 },
  btn: { flex: 1, borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  cancel: { backgroundColor: theme.colors.surfacePressed },
  ok: { backgroundColor: theme.colors.primary },
  cancelText: { color: theme.colors.text.primary, fontSize: 15, fontWeight: '600' },
  okText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
}));
