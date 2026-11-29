import { describe, expect, it } from 'vitest';
import {
  MAX_SAVED_ADDRESSES, MAX_WITHDRAWALS, addSavedAddress, canReplace,
  clearSettledWithdrawals, hasSavedAddress, hasSettledWithdrawals,
  isFirstTimeRecipient, isSavedAddress, isWithdrawalRecord, parseList, pendingOnChain,
  pendingWithdrawals, planPendingResolutions, removeSavedAddress, resolveDepositPayment,
  setWithdrawalStatus,
  unresolvedOnChain, updateWithdrawal, upsertWithdrawal, withdrawalChainId, withdrawalStateKey,
  type SavedAddress, type WithdrawalRecord,
} from '../withdrawLocal';

const ADDR = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';
const OTHER = '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23';

const rec = (hash: string, status: WithdrawalRecord['status'] = 'pending'): WithdrawalRecord => ({
  hash, symbol: 'USDT', amount: '1.5', to: ADDR, network: 'Ethereum', at: 1, status,
});

describe('saved withdrawal addresses', () => {
  it('adds newest first and deduplicates case-insensitively', () => {
    const list = addSavedAddress([], ADDR, ' Binance ', 10);
    expect(list).toEqual([{ address: ADDR, label: 'Binance', addedAt: 10 }]);

    const relabelled = addSavedAddress(list, ADDR.toLowerCase(), 'Exchange', 20);
    expect(relabelled).toEqual([{ address: ADDR.toLowerCase(), label: 'Exchange', addedAt: 20 }]);
  });

  it('drops a blank label and caps the list', () => {
    expect(addSavedAddress([], ADDR, '   ', 1)[0].label).toBeUndefined();
    let list: SavedAddress[] = [];
    for (let i = 0; i < MAX_SAVED_ADDRESSES + 5; i++) {
      list = addSavedAddress(list, `0x${i.toString(16).padStart(40, '0')}`);
    }
    expect(list).toHaveLength(MAX_SAVED_ADDRESSES);
  });

  it('removes and finds addresses regardless of case', () => {
    const list = addSavedAddress([], ADDR);
    expect(hasSavedAddress(list, ADDR.toLowerCase())).toBe(true);
    expect(removeSavedAddress(list, ADDR.toLowerCase())).toEqual([]);
  });
});

describe('withdrawal history', () => {
  it('upserts by hash, newest first, capped', () => {
    let list: WithdrawalRecord[] = [];
    list = upsertWithdrawal(list, rec('0xaa'));
    list = upsertWithdrawal(list, rec('0xbb'));
    expect(list.map((r) => r.hash)).toEqual(['0xbb', '0xaa']);

    list = upsertWithdrawal(list, { ...rec('0xaa'), status: 'success' });
    expect(list.map((r) => [r.hash, r.status])).toEqual([
      ['0xaa', 'success'],
      ['0xbb', 'pending'],
    ]);

    for (let i = 0; i < MAX_WITHDRAWALS + 3; i++) list = upsertWithdrawal(list, rec(`0x${i}`));
    expect(list).toHaveLength(MAX_WITHDRAWALS);
  });

  it('updates a status and lists only pending rows', () => {
    const list = [rec('a'), rec('b', 'success')];
    expect(setWithdrawalStatus(list, 'a', 'failed')[0].status).toBe('failed');
    expect(pendingWithdrawals(list).map((r) => r.hash)).toEqual(['a']);
  });
});

describe('persisted JSON parsing', () => {
  it('ignores malformed rows and bad JSON', () => {
    expect(parseList('not json', isSavedAddress)).toEqual([]);
    expect(parseList('{"a":1}', isSavedAddress)).toEqual([]);
    expect(
      parseList(
        JSON.stringify([{ address: ADDR, addedAt: 1 }, { nope: true }]),
        isSavedAddress
      )
    ).toEqual([{ address: ADDR, addedAt: 1 }]);
  });

  it('validates withdrawal rows', () => {
    expect(isWithdrawalRecord(rec('x'))).toBe(true);
    expect(isWithdrawalRecord({ ...rec('x'), status: 'weird' })).toBe(false);
    expect(isWithdrawalRecord({ hash: 'x' })).toBe(false);
    // New optional replacement fields are accepted and type-checked.
    expect(isWithdrawalRecord({
      ...rec('x'),
      chainId: 1,
      from: OTHER,
      nonce: '4',
      gasLimit: '21000',
      maxFeePerGas: '100',
      maxPriorityFeePerGas: '2',
      txTo: ADDR,
      value: '0',
      data: '0x',
      replaces: '0xold',
      replacedBy: '0xnew',
      kind: 'transfer',
    })).toBe(true);
    expect(isWithdrawalRecord({ ...rec('x'), chainId: 'one' })).toBe(false);
    expect(isWithdrawalRecord({ ...rec('x'), from: 7 })).toBe(false);
    expect(isWithdrawalRecord(rec('x', 'dropped'))).toBe(true);
  });
});

describe('chain-scoped history', () => {
  it('treats legacy rows (no chainId) as mainnet', () => {
    expect(withdrawalChainId(rec('legacy'))).toBe(1);
    expect(withdrawalChainId({ ...rec('sep'), chainId: 11155111 })).toBe(11155111);
  });

  it('only re-queries pending rows of the selected chain', () => {
    const list = [
      { ...rec('a'), chainId: 1 },
      { ...rec('b'), chainId: 11155111 },
      rec('legacy'),
      { ...rec('done', 'success'), chainId: 1 },
    ];
    expect(pendingOnChain(list, 1).map((r) => r.hash)).toEqual(['a', 'legacy']);
    expect(pendingOnChain(list, 11155111).map((r) => r.hash)).toEqual(['b']);
  });

  it('scopes pending state to the signing account, keeping legacy rows', () => {
    const list = [
      { ...rec('mine'), chainId: 1, from: ADDR },
      { ...rec('theirs'), chainId: 1, from: OTHER },
      { ...rec('legacy'), chainId: 1 },
    ];
    expect(pendingOnChain(list, 1, ADDR).map((r) => r.hash)).toEqual(['mine', 'legacy']);
    expect(pendingOnChain(list, 1, OTHER).map((r) => r.hash)).toEqual(['theirs', 'legacy']);
  });

  it('updates a row without changing its hash', () => {
    const list = updateWithdrawal([rec('a')], 'a', { status: 'replaced' });
    expect(list[0]).toMatchObject({ hash: 'a', status: 'replaced' });
  });

  it('shows a row replaced by a cancel as cancelled, not merely replaced', () => {
    const original = { ...rec('a', 'replaced'), kind: 'transfer' as const, replacedBy: 'b' };
    expect(withdrawalStateKey(original, { kind: 'cancel' })).toBe('cancelled');
    expect(withdrawalStateKey(original, { kind: 'transfer' })).toBe('replaced');
    const cancelRow = { ...rec('b', 'success'), kind: 'cancel' as const };
    expect(withdrawalStateKey(cancelRow)).toBe('success');
  });
});

describe('dismissal and scoped clearing', () => {
  it('stops a dismissed legacy row from blocking while still watching it', () => {
    const dismissed = { ...rec('legacy'), dismissed: true, chainId: 1 };
    const list = [dismissed];
    expect(pendingOnChain(list, 1, ADDR)).toEqual([]);
    expect(unresolvedOnChain(list, 1, ADDR).map((r) => r.hash)).toEqual(['legacy']);
    expect(canReplace({ ...dismissed, nonce: '1', maxFeePerGas: '2', maxPriorityFeePerGas: '1', txTo: ADDR })).toBe(false);
    expect(withdrawalStateKey(dismissed)).toBe('dismissed');
    // A receipt that arrives later still resolves it (and can announce it).
    expect(planPendingResolutions(list, null, new Map([['legacy', 'success']])))
      .toEqual([{ hash: 'legacy', status: 'success' }]);
  });

  it('clearing settled history keeps pending rows of another account or chain', () => {
    const list = [
      { ...rec('mineDone', 'success'), chainId: 1, from: ADDR },
      { ...rec('otherAccount', 'success'), chainId: 1, from: OTHER },
      { ...rec('otherChain', 'success'), chainId: 11155111, from: ADDR },
      { ...rec('otherChainPending'), chainId: 11155111, from: ADDR },
      { ...rec('mineLegacyDone', 'failed'), chainId: 1 },
      { ...rec('minePending'), chainId: 1, from: ADDR },
    ];
    const next = clearSettledWithdrawals(list, 1, ADDR);
    expect(next.map((r) => r.hash)).toEqual([
      'otherAccount',
      'otherChain',
      'otherChainPending',
      'minePending',
    ]);
    // The surviving pending row still blocks a send on its own chain.
    expect(pendingOnChain(next, 11155111, ADDR).map((r) => r.hash)).toEqual(['otherChainPending']);
  });

  it('accepts a deposit payment row and its dismissal flag', () => {
    expect(isWithdrawalRecord({ ...rec('d'), kind: 'deposit', dismissed: true })).toBe(true);
    expect(isWithdrawalRecord({ ...rec('d'), kind: 'deposit', dismissed: 'yes' })).toBe(false);
  });

  it('offers Clear only when a settled row of this account and chain exists', () => {
    const settledOtherAccount = { ...rec('otherDone', 'success'), chainId: 1, from: OTHER };
    const settledOtherChain = { ...rec('sepDone', 'success'), chainId: 11155111, from: ADDR };
    const mine = { ...rec('mineDone', 'success'), chainId: 1, from: ADDR };
    expect(hasSettledWithdrawals([rec('pending')], 1, ADDR)).toBe(false);
    expect(hasSettledWithdrawals([settledOtherAccount], 1, ADDR)).toBe(false);
    expect(hasSettledWithdrawals([settledOtherChain], 1, ADDR)).toBe(false);
    expect(hasSettledWithdrawals([mine], 11155111, ADDR)).toBe(false);
    expect(hasSettledWithdrawals([mine], 1, ADDR)).toBe(true);
  });
});

describe('deposit payment outcome', () => {
  const depositRow = (
    hash: string,
    status: WithdrawalRecord['status'],
    patch: Partial<WithdrawalRecord> = {}
  ): WithdrawalRecord => ({
    ...rec(hash, status),
    kind: 'deposit',
    chainId: 1,
    from: ADDR,
    nonce: '4',
    ...patch,
  });

  it('treats a deposit whose speed-up mined as sent, not failed', () => {
    const original = depositRow('orig', 'replaced', { replacedBy: 'fast' });
    const speedUp = depositRow('fast', 'success');
    const resolved = resolveDepositPayment(original, [original, speedUp]);
    expect(resolved.record.hash).toBe('fast');
    expect(resolved.outcome).toBe('sent');
  });

  it('finds the mined same-nonce sibling when the explicit link is missing', () => {
    const original = depositRow('orig', 'replaced');
    const speedUp = depositRow('fast', 'success');
    expect(resolveDepositPayment(original, [original, speedUp])).toEqual({
      record: speedUp,
      outcome: 'sent',
    });
  });

  it('treats a cancelled deposit as not sent, even though the cancel itself succeeded', () => {
    const original = depositRow('orig', 'replaced', { replacedBy: 'cancel' });
    const cancel = depositRow('cancel', 'success', { kind: 'cancel' });
    expect(resolveDepositPayment(original, [original, cancel])).toEqual({
      record: cancel,
      outcome: 'not-sent',
    });
  });

  it('does not guess failure when a replacement is still unknown', () => {
    const original = depositRow('orig', 'replaced', { replacedBy: 'missing' });
    expect(resolveDepositPayment(original, [original]).outcome).toBe('pending');
  });

  it('follows a speed-up while both the original and the replacement are pending', () => {
    // The replacement is selected as soon as it is broadcast; waiting for the
    // original to be marked `replaced` listed the same payment twice.
    const original = depositRow('orig', 'pending', { replacedBy: 'fast' });
    const speedUp = depositRow('fast', 'pending');
    const resolved = resolveDepositPayment(original, [original, speedUp]);
    expect(resolved.record.hash).toBe('fast');
    expect(resolved.outcome).toBe('pending');
  });

  it('reports the replaced transaction, not the original, when the replacement reverted', () => {
    const original = depositRow('orig', 'pending', { replacedBy: 'fast' });
    const speedUp = depositRow('fast', 'failed');
    const resolved = resolveDepositPayment(original, [original, speedUp]);
    expect(resolved.record.hash).toBe('fast');
    expect(resolved.outcome).toBe('not-sent');
  });

  it('follows a chain of replacements to the transaction that finally mined', () => {
    const first = depositRow('one', 'pending', { replacedBy: 'two' });
    const second = depositRow('two', 'replaced', { replacedBy: 'three' });
    const third = depositRow('three', 'success');
    const resolved = resolveDepositPayment(first, [first, second, third]);
    expect(resolved.record.hash).toBe('three');
    expect(resolved.outcome).toBe('sent');
  });
});

describe('nonce-aware pending resolution', () => {
  const row = (hash: string, nonce: string): WithdrawalRecord => ({
    ...rec(hash), nonce, from: ADDR,
  });

  it('marks a consumed nonce with no receipt as dropped', () => {
    const plan = planPendingResolutions(
      [row('a', '4')],
      5n,
      new Map([['a', null]])
    );
    expect(plan).toEqual([{ hash: 'a', status: 'dropped' }]);
  });

  it('does not drop a row while its nonce is still current or unread', () => {
    expect(planPendingResolutions([row('a', '4')], 4n, new Map([['a', null]]))).toEqual([]);
    expect(planPendingResolutions([row('a', '4')], null, new Map([['a', null]]))).toEqual([]);
    // A failed receipt read is unknown, never "no receipt".
    expect(planPendingResolutions([row('a', '4')], 5n, new Map())).toEqual([]);
  });

  it('marks the losing sibling replaced when one same-nonce row mined', () => {
    const plan = planPendingResolutions(
      [row('original', '4'), row('replacement', '4')],
      5n,
      new Map([['original', null], ['replacement', 'success']])
    );
    expect(plan).toEqual([
      { hash: 'replacement', status: 'success' },
      { hash: 'original', status: 'replaced' },
    ]);
  });

  it('resolves a mined original and its replacement in either arrival order', () => {
    const plan = planPendingResolutions(
      [row('replacement', '4'), row('original', '4')],
      5n,
      new Map([['replacement', null], ['original', 'failed']])
    );
    expect(plan).toContainEqual({ hash: 'original', status: 'failed' });
    expect(plan).toContainEqual({ hash: 'replacement', status: 'replaced' });
  });
});

describe('recipient safety', () => {
  const saved: SavedAddress[] = [{ address: ADDR, addedAt: 1 }];

  it('warns only for an address never saved or used', () => {
    expect(isFirstTimeRecipient([], [], OTHER)).toBe(true);
    expect(isFirstTimeRecipient([], saved, ADDR)).toBe(false);
    expect(isFirstTimeRecipient([rec('x')], [], ADDR)).toBe(false);
    // Case differences are still the same address.
    expect(isFirstTimeRecipient([rec('x')], [], ADDR.toLowerCase())).toBe(false);
  });

  it('offers replacement only for this account with nonce and fees recorded', () => {
    const replaceable = {
      ...rec('a'),
      from: ADDR,
      nonce: '1',
      maxFeePerGas: '2',
      maxPriorityFeePerGas: '1',
      txTo: ADDR,
    };
    expect(canReplace(rec('a'))).toBe(false);
    expect(canReplace(replaceable)).toBe(true);
    expect(canReplace(replaceable, ADDR)).toBe(true);
    // Another key's pending nonce must never be re-signed.
    expect(canReplace(replaceable, OTHER)).toBe(false);
    // A legacy row without `from` is not replaceable (dismiss instead).
    expect(canReplace({ ...replaceable, from: undefined })).toBe(false);
    expect(canReplace({ ...replaceable, status: 'success' })).toBe(false);
  });
});
