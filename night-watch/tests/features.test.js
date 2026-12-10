import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFacts, resolveFact, isKnownKeyword } from '../src/features.js';

function makeSession(overrides = {}) {
  return {
    accounts: new Map([
      ['A-1', { account_id: 'A-1', customer_id: 'C-1', balance: 50000, available: 50000, frozen: false }],
    ]),
    fraudPayees: new Set(),
    history: [],
    ...overrides,
  };
}

function makeCustomer(id = 'C-1') {
  return {
    id,
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 365,
    last_active_days: 2,
    avg_monthly_out: 20000,
    home_geo: 'Dhaka',
  };
}

test('built-in facts: all 8 keywords and applicability', () => {
  const session = makeSession({
    fraudPayees: new Set(['X-BAD']),
    history: [
      {
        seq: 1,
        type: 'BENEFICIARY_ADD',
        ts: '2026-12-10T22:10:00+06:00',
        customer: makeCustomer('C-1'),
        beneficiary: { account_id: 'X-BAD', bank: 'B', name: 'N' },
      },
    ],
  });

  const transfer = {
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T23:25:30+06:00',
    customer: makeCustomer('C-1'),
    account_id: 'A-1',
    amount: 5000,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: { account_id: 'X-BAD', bank: 'B', name: 'N', first_seen: '2026-12-08' },
  };

  const facts = computeFacts(
    [
      'account.balance',
      'txn.hour',
      'txn.geo_is_home',
      'txn.amount_pct_of_monthly_avg',
      'counterparty.is_new',
      'counterparty.first_seen_days',
      'counterparty.confirmed_fraud',
      'counterparty.mins_since_beneficiary_add',
    ],
    transfer,
    session
  );

  assert.deepEqual(facts, {
    'account.balance': 50000,
    'txn.hour': 23,
    'txn.geo_is_home': true,
    'txn.amount_pct_of_monthly_avg': 25,
    'counterparty.is_new': false,
    'counterparty.first_seen_days': 2,
    'counterparty.confirmed_fraud': true,
    'counterparty.mins_since_beneficiary_add': 75,
  });

  // Non-transfer money-out (BILL_PAY has no geo, no counterparty)
  const bill = {
    seq: 3,
    type: 'BILL_PAY',
    ts: '2026-12-10T00:05:00+06:00',
    customer: { ...makeCustomer('C-1'), avg_monthly_out: 0 },
    account_id: 'A-1',
    amount: 100,
    biller_category: 'ELECTRICITY',
  };
  const billFacts = computeFacts(
    ['txn.hour', 'txn.geo_is_home', 'txn.amount_pct_of_monthly_avg', 'counterparty.is_new'],
    bill,
    session
  );
  assert.deepEqual(billFacts, {
    'txn.hour': 0,
    'txn.geo_is_home': null,
    'txn.amount_pct_of_monthly_avg': 10000, // floor(100*100/max(1,0))
    'counterparty.is_new': null,
  });
});

test('window boundaries [t - W, t] inclusive and current-event inclusion/exclusion', () => {
  const session = makeSession({
    history: [
      // Exactly 30m before 23:30:00 -> 23:00:00 (INCLUDED)
      {
        seq: 1,
        type: 'TRANSFER',
        ts: '2026-12-10T23:00:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 1000,
        counterparty: { account_id: 'X-1', first_seen: null },
      },
      // 30m + 1s before 23:30:00 -> 22:59:59 (EXCLUDED)
      // Wait: ts is strictly increasing, so put 22:59:59 first in real usage; here test exact boundary
    ],
  });
  session.history.unshift({
    seq: 0,
    type: 'TRANSFER',
    ts: '2026-12-10T22:59:59+06:00',
    customer: makeCustomer('C-1'),
    account_id: 'A-1',
    amount: 9999,
    counterparty: { account_id: 'X-1', first_seen: null },
  });

  const curr = {
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T23:30:00+06:00',
    customer: makeCustomer('C-1'),
    account_id: 'A-1',
    amount: 2500,
    counterparty: { account_id: 'X-1', first_seen: null },
  };

  const facts = computeFacts(
    ['f.out_count_30m', 'f.out_sum_30m', 'f.out_sum_30m_inc', 'f.payers_60m', 'f.cp_senders_30m'],
    curr,
    session
  );
  assert.equal(facts['f.out_count_30m'], 1);
  assert.equal(facts['f.out_sum_30m'], 1000);
  assert.equal(facts['f.out_sum_30m_inc'], 3500);
  assert.equal(facts['f.payers_60m'], 1); // A-1 from history
  assert.equal(facts['f.cp_senders_30m'], 1); // A-1 (distinct)
});

test('all 49 historical features resolve with exact semantics and empty-history defaults', () => {
  const all49 = [
    'f.agents_90m', 'f.bills_20m', 'f.card_30m', 'f.card_cnt_5m', 'f.card_count_10m',
    'f.card_max_120m', 'f.card_max_30m', 'f.card_txn_15m', 'f.cash_count_60m', 'f.cash_max_45m',
    'f.cashouts_10m', 'f.cp_senders_30m', 'f.cust_amt_60m', 'f.dev_big_60m', 'f.dev_fail_30m',
    'f.dev_people_60m', 'f.devices_60m', 'f.failed_25m',
    'f.failed_logins_20m', 'f.failed_logins_30m', 'f.failed_logins_45m', 'f.failed_logins_60m',
    'f.last_memo', 'f.last_out_memo', 'f.last_reset_method',
    'f.mins_since_device_change', 'f.mins_since_fail', 'f.mins_since_login',
    'f.mins_since_out', 'f.mins_since_reset', 'f.mins_since_sim_swap', 'f.new_device',
    'f.out_cnt_60m',
    'f.out_count_10m', 'f.out_count_15m', 'f.out_count_20m', 'f.out_count_25m', 'f.out_count_30m',
    'f.out_new_sum_90m', 'f.out_sum_30m_inc',
    'f.out_sum_15m', 'f.out_sum_30m', 'f.out_sum_60m', 'f.out_sum_90m',
    'f.payers_60m', 'f.senders_15m', 'f.senders_to_cp_60m', 'f.small_card_10m', 'f.tr_max_60m',
  ];
  assert.equal(all49.length, 49);
  for (const name of all49) {
    assert.equal(isKnownKeyword(name), true, `Expected ${name} to be known`);
  }

  // Empty history on a TRANSFER with all keys present
  const emptySession = makeSession();
  const fullTransfer = {
    seq: 1,
    type: 'TRANSFER',
    ts: '2026-12-10T23:00:00+06:00',
    customer: makeCustomer('C-1'),
    account_id: 'A-1',
    amount: 500,
    device_id: 'D-1',
    counterparty: { account_id: 'X-1', first_seen: null },
  };
  const emptyFacts = computeFacts(all49, fullTransfer, emptySession);
  // Card features are null because TRANSFER has no card_id!
  assert.equal(emptyFacts['f.card_30m'], null);
  assert.equal(emptyFacts['f.card_max_120m'], null);
  assert.equal(emptyFacts['f.small_card_10m'], null);
  // Max/latest/mins_since features are null on empty history
  assert.equal(emptyFacts['f.cash_max_45m'], null);
  assert.equal(emptyFacts['f.tr_max_60m'], null);
  assert.equal(emptyFacts['f.last_memo'], null);
  assert.equal(emptyFacts['f.mins_since_sim_swap'], null);
  // Count/sum/distinct with present keys are 0 (or current-inclusive)
  assert.equal(emptyFacts['f.out_count_10m'], 0);
  assert.equal(emptyFacts['f.out_sum_30m_inc'], 500);
  assert.equal(emptyFacts['f.senders_15m'], 1);
  assert.equal(emptyFacts['f.senders_to_cp_60m'], 1);
  assert.equal(emptyFacts['f.payers_60m'], 0);
});

test('latest_field returns null if most recent matching event lacks field, and event.* path resolution', () => {
  const session = makeSession({
    history: [
      { seq: 1, type: 'TRANSFER', ts: '2026-12-10T22:00:00+06:00', account_id: 'A-1', memo: 'first' },
      { seq: 2, type: 'TRANSFER', ts: '2026-12-10T22:05:00+06:00', account_id: 'A-1', memo: null },
    ],
  });
  const curr = { seq: 3, type: 'TRANSFER', ts: '2026-12-10T22:10:00+06:00', account_id: 'A-1', memo: '' };
  assert.equal(resolveFact('f.last_memo', curr, session), null);
  assert.equal(resolveFact('f.last_out_memo', curr, session), null);
  assert.equal(resolveFact('event.memo', curr, session), '');
  assert.equal(resolveFact('f.nonexistent_feature', curr, session), undefined);
});

test('out-of-order timestamps, future timestamps, and missing keys', () => {
  const session = makeSession({
    history: [
      // Later seq (2) has an OLD timestamp outside 10m window, followed by seq (3) IN window,
      // and seq (4) in the FUTURE relative to curr (23:20:00).
      { seq: 1, type: 'SIM_SWAP', ts: '2026-12-10T23:10:00+06:00', customer: makeCustomer('C-1') },
      { seq: 2, type: 'TRANSFER', ts: '2026-12-10T22:00:00+06:00', account_id: 'A-1', amount: 100 },
      { seq: 3, type: 'TRANSFER', ts: '2026-12-10T23:15:00+06:00', account_id: 'A-1', amount: 200 },
      { seq: 4, type: 'TRANSFER', ts: '2026-12-10T23:25:00+06:00', account_id: 'A-1', amount: 9999 },
      { seq: 5, type: 'SIM_SWAP', ts: '2026-12-10T23:30:00+06:00', customer: makeCustomer('C-1') },
    ],
  });

  const curr = {
    seq: 6,
    type: 'TRANSFER',
    ts: '2026-12-10T23:20:00+06:00',
    customer: makeCustomer('C-1'),
    account_id: 'A-1',
    amount: 300,
    counterparty: { account_id: 'X-1', first_seen: null },
  };

  // Must NOT break at seq 2 (22:00); must still count seq 3 (23:15), and must ignore future seq 4 & seq 5!
  assert.equal(resolveFact('f.out_count_10m', curr, session), 1);
  assert.equal(resolveFact('f.out_sum_15m', curr, session), 200);
  assert.equal(resolveFact('f.mins_since_sim_swap', curr, session), 10); // 23:20 - 23:10, ignores 23:30!
  // Missing key (no device_id on curr) -> null
  assert.equal(resolveFact('f.dev_big_60m', curr, session), null);
});
