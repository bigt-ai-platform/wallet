import * as React from 'react';
import { useWallet } from '@/state/wallet';
import { ethereumKey } from '@/lib/walletKeys';
import { accountFromPrivateKey, getIncomingDeposits } from '@/services/eth';
import { getEthChain } from '@/services/ethRpc';
import { notifySystemMessage } from '@/services/systemMessages';
import {
  notifyWithdrawalOnce, readEthActivityState, reconcileWithdrawals, writeEthActivityState,
} from '@/services/ethActivity';
import { planDepositNotices, planWithdrawalNotices } from '@/lib/eth/activity';
import { formatUnits } from '@/lib/eth/units';
import i18n from '@/lib/i18n';

/**
 * App-wide Ethereum activity watcher.
 *
 * Withdrawals are only tracked while `/withdraw` is open, and Ethereum deposits
 * raised no notice at all (unlike L0's `IncomingPaymentWatcher`). This watcher
 * runs wherever the app is mounted:
 *
 *  - pending withdrawals of the **selected** chain and this signing account are
 *    polled every few seconds and finalize their history row + one system
 *    notice; a nonce consumed without a receipt is resolved as dropped/replaced;
 *  - incoming deposits are scanned about once a minute. The first **complete**
 *    scan only seeds the baseline, then at most five new rows announce per
 *    tick — the same rules as the L0 incoming-payment watcher.
 *
 * Same process lifetime as the other watchers: the WebView poller stops when
 * the OS kills the app.
 */

const DEPOSIT_POLL_MS = 60_000;
const WITHDRAW_POLL_MS = 5_000;

export default function EthActivityWatcher() {
  const { getUnlockedWallet } = useWallet();
  const wallet = getUnlockedWallet();
  const ethKey = wallet ? ethereumKey(wallet) : null;
  const privateKey = ethKey?.privateKey;
  const account = React.useMemo(
    () => (privateKey ? accountFromPrivateKey(privateKey) : ''),
    [privateKey]
  );

  React.useEffect(() => {
    if (!account) return undefined;
    let disposed = false;
    let withdrawalsInFlight = false;
    let depositsInFlight = false;

    const tickWithdrawals = async () => {
      if (disposed || withdrawalsInFlight) return;
      withdrawalsInFlight = true;
      try {
        const chain = getEthChain();
        const { rows, resolved } = await reconcileWithdrawals(chain, account);
        if (disposed || resolved.length === 0) return;
        // The pure planner drops already-notified hashes and caps the batch;
        // the shared notifier performs the durable dedupe + message.
        const plan = planWithdrawalNotices(
          readEthActivityState(account, chain.chainId),
          resolved.filter((entry) => entry.status === 'success' || entry.status === 'failed')
        );
        for (const entry of plan.notices) {
          const row = rows.find((item) => item.hash === entry.hash);
          if (row) {
            notifyWithdrawalOnce(
              row,
              entry.status === 'failed' ? 'failed' : 'success',
              account,
              chain.chainId
            );
          }
        }
      } catch {
        /* best effort: the next tick retries */
      } finally {
        withdrawalsInFlight = false;
      }
    };

    const tickDeposits = async () => {
      if (disposed || depositsInFlight) return;
      depositsInFlight = true;
      try {
        const chain = getEthChain();
        const scan = await getIncomingDeposits(account, chain);
        if (disposed) return;
        const state = readEthActivityState(account, chain.chainId);
        // A partial scan is never a baseline: an empty partial scan would mark
        // the wallet seeded and announce old history on the next good tick.
        const plan = planDepositNotices(state, scan.rows, { complete: !scan.incomplete });
        if (plan.state !== state) writeEthActivityState(account, chain.chainId, plan.state);
        for (const row of plan.notices) {
          notifySystemMessage({
            tone: 'success',
            title: i18n.t('system.ethDepositTitle'),
            body: i18n.t('system.ethDepositBody', {
              amount: formatUnits(row.amount, row.decimals, i18n.language || 'en'),
              symbol: row.symbol,
              hash: `${row.hash.slice(0, 12)}…`,
            }),
          });
        }
        // A partial scan only means some chunk was not read; rows it did
        // return are announced normally, and a deposit in the missed chunk
        // appears on a later tick.
      } catch {
        /* the baseline is only written after a successful scan */
      } finally {
        depositsInFlight = false;
      }
    };

    void tickWithdrawals();
    void tickDeposits();
    const withdrawalTimer = setInterval(() => { void tickWithdrawals(); }, WITHDRAW_POLL_MS);
    const depositTimer = setInterval(() => { void tickDeposits(); }, DEPOSIT_POLL_MS);
    return () => {
      disposed = true;
      clearInterval(withdrawalTimer);
      clearInterval(depositTimer);
    };
  }, [account]);

  return null;
}
