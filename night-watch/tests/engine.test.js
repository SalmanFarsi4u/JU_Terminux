import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCondition, evaluateRules, collectRequiredFacts } from '../src/engine.js';

function makeSession() {
  return {
    accounts: new Map([
      ['A-1', { accountId: 'A-1', customerId: 'C-1', availableBalance: 50000, frozen: false }],
    ]),
    confirmedFraudPayees: new Set(),
    history: [],
  };
}

test('operators: strict types, missing/null, NFC contains_any, empty arrays, >32-bit ints', () => {
  const facts = {
    'event.amount': 5000000000, // > 32-bit
    'counterparty.is_new': true,
    'event.memo': 'Café PAY',
    'event.empty_str': '',
    'event.missing': null,
  };
  const get = (k) => facts[k];

  // Strict type checks
  assert.equal(evaluateCondition({ fact: 'counterparty.is_new', op: 'eq', value: 1 }, get), false);
  assert.equal(evaluateCondition({ fact: 'counterparty.is_new', op: 'neq', value: 1 }, get), false);
  assert.equal(evaluateCondition({ fact: 'counterparty.is_new', op: 'eq', value: true }, get), true);
  assert.equal(evaluateCondition({ fact: 'event.amount', op: 'gt', value: 4999999999 }, get), true);

  // Missing/null returns false even for neq and not_in; not wraps false -> true
  assert.equal(evaluateCondition({ fact: 'event.missing', op: 'is_missing', value: null }, get), true);
  assert.equal(evaluateCondition({ fact: 'event.empty_str', op: 'is_missing', value: null }, get), false);
  assert.equal(evaluateCondition({ fact: 'event.missing', op: 'neq', value: 'X' }, get), false);
  assert.equal(evaluateCondition({ fact: 'event.missing', op: 'not_in', value: ['X'] }, get), false);
  assert.equal(
    evaluateCondition({ not: { fact: 'event.missing', op: 'neq', value: 'X' } }, get),
    true
  );

  // in / not_in
  assert.equal(evaluateCondition({ fact: 'event.amount', op: 'in', value: [] }, get), false);
  assert.equal(evaluateCondition({ fact: 'event.amount', op: 'not_in', value: [] }, get), true);
  assert.equal(evaluateCondition({ fact: 'counterparty.is_new', op: 'in', value: [1, 'true'] }, get), false);

  // contains_any with NFC & case folding & empty string
  assert.equal(
    evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: ['cafe\u0301'] }, get),
    true
  );
  assert.equal(
    evaluateCondition({ fact: 'event.empty_str', op: 'contains_any', value: [''] }, get),
    true
  );
  assert.equal(
    evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [] }, get),
    false
  );

  // Empty all / any
  assert.equal(evaluateCondition({ all: [] }, get), true);
  assert.equal(evaluateCondition({ any: [] }, get), false);
});

test('rule sorting, disabled rules, stop behavior, and fact collection across all enabled rules', () => {
  const ruleset = {
    version: 'R-TEST',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id: 'R-DISABLED',
        priority: 1,
        enabled: false,
        when: { fact: 'f.bills_20m', op: 'gte', value: 0 },
        then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true },
        stop: true,
      },
      {
        id: 'R-B',
        priority: 10,
        enabled: true,
        when: {
          all: [
            { fact: 'event.amount', op: 'gte', value: 1000 },
            { fact: 'f.out_count_10m', op: 'gte', value: 0 },
          ],
        },
        then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
        stop: true,
      },
      {
        id: 'R-A',
        priority: 10,
        enabled: true,
        when: { fact: 'f.failed_logins_45m', op: 'gte', value: 99 },
        then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false },
        stop: false,
      },
      {
        id: 'R-AFTER-STOP',
        priority: 20,
        enabled: true,
        when: { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
        stop: false,
      },
    ],
  };

  const required = collectRequiredFacts(ruleset);
  // Disabled rule's f.bills_20m excluded; event.amount excluded; post-stop f.mins_since_sim_swap included!
  assert.deepEqual(new Set(required), new Set(['f.failed_logins_45m', 'f.out_count_10m', 'f.mins_since_sim_swap']));

  const event = {
    seq: 1,
    type: 'TRANSFER',
    ts: '2026-12-10T23:00:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 10000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 5000,
    counterparty: { account_id: 'X-1', first_seen: null },
  };

  const res = evaluateRules(ruleset, event, makeSession());
  assert.equal(res.decision, 'HOLD');
  assert.deepEqual(res.matched_rules, ['R-B']);
  assert.deepEqual(res.reason_codes, ['ACCOUNT_TAKEOVER']);
  assert.equal(res.freeze, false);
  // All enabled rules' facts present, including post-stop rule's null fact
  assert.deepEqual(res.facts, {
    'f.failed_logins_45m': 0,
    'f.out_count_10m': 0,
    'f.mins_since_sim_swap': null,
  });
});
