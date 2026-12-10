import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initSessionLedger, processEvent } from '../src/pipeline.js';

function createBaseSession(overrides = {}) {
  const session = {
    sessionId: 'S-TEST',
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 2,
      gap_timeout_ms: 1500,
    },
    accounts: new Map(),
    ruleset: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
    holds: new Map(),
    holdsByHour: new Map(),
    fraudPayees: new Set(),
    history: [],
    processedBySeq: new Map(),
    // Sequencing-owned fields (must never be mutated by pipeline)
    nextSeq: 1,
    waiting: new Map(),
    responses: new Map(),
    skipped: new Set(),
    gapTimer: null,
    ...overrides,
  };
  return session;
}

test('pipeline: money-in credits frozen accounts; frozen & insufficient funds precedence', () => {
  const session = createBaseSession();
  initSessionLedger(session, {
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }],
  }, {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id: 'R-FREEZE',
        priority: 1,
        enabled: true,
        when: { fact: 'event.amount', op: 'gte', value: 500 },
        then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
        stop: true,
      },
    ],
  });

  // 1. Insufficient funds checked BEFORE rules
  const resInsuff = processEvent(session, {
    seq: 2,
    type: 'BILL_PAY',
    ts: '2026-12-10T22:35:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 2000,
    biller_category: 'ELECTRICITY',
  });
  assert.equal(resInsuff.body.decision, 'DECLINE');
  assert.deepEqual(resInsuff.body.reason_codes, ['INSUFFICIENT_FUNDS']);
  assert.equal(resInsuff.body.balance_after, 1000);
  assert.equal(session.accounts.get('A-1').frozen, false);

  // 2. Rule triggers DECLINE + FREEZE
  const resFreeze = processEvent(session, {
    seq: 3,
    type: 'BILL_PAY',
    ts: '2026-12-10T22:36:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 600,
    biller_category: 'ELECTRICITY',
  });
  assert.equal(resFreeze.body.decision, 'DECLINE');
  assert.deepEqual(resFreeze.body.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);
  assert.equal(session.accounts.get('A-1').frozen, true);

  // 3. Frozen account declines subsequent money-out at Step 2
  const resFrozenOut = processEvent(session, {
    seq: 4,
    type: 'BILL_PAY',
    ts: '2026-12-10T22:37:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 100,
    biller_category: 'ELECTRICITY',
  });
  assert.equal(resFrozenOut.body.decision, 'DECLINE');
  assert.deepEqual(resFrozenOut.body.reason_codes, ['ACCOUNT_FROZEN']);

  // 4. Money-in credits even a frozen account!
  const resIn = processEvent(session, {
    seq: 5,
    type: 'SALARY_CREDIT',
    ts: '2026-12-10T22:38:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 5000,
    source: 'ACME',
  });
  assert.equal(resIn.body.decision, 'APPROVE');
  assert.equal(resIn.body.balance_after, 6000);
  assert.equal(session.accounts.get('A-1').available, 6000);
  assert.equal(session.accounts.get('A-1').balance, 6000);
});

test('pipeline: HOLD capacity per Dhaka hour, INTERNAL transfers, and ANALYST_VERDICT', () => {
  const session = createBaseSession();
  initSessionLedger(session, {
    accounts: [
      { account_id: 'A-1', customer_id: 'C-1', balance: 10000 },
      { account_id: 'A-2', customer_id: 'C-2', balance: 1000 },
    ],
  }, {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id: 'R-HOLD',
        priority: 1,
        enabled: true,
        when: { fact: 'event.amount', op: 'gte', value: 1000 },
        then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
        stop: true,
      },
    ],
  });

  // Hold 1 in hour 22 (INTERNAL transfer -> receiver NOT credited yet)
  const h1 = processEvent(session, {
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T22:10:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 2000,
    rail: 'INTERNAL',
    counterparty: { account_id: 'A-2', bank: 'Byte City', name: 'C2', first_seen: null },
  });
  assert.equal(h1.body.decision, 'HOLD');
  assert.equal(h1.body.balance_after, 8000);
  assert.equal(session.accounts.get('A-2').available, 1000);

  // Hold 2 in hour 22 (external)
  const h2 = processEvent(session, {
    seq: 3,
    type: 'TRANSFER',
    ts: '2026-12-10T22:20:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 1000,
    rail: 'NPSB',
    counterparty: { account_id: 'X-99', bank: 'Other', name: 'Bad', first_seen: null },
  });
  assert.equal(h2.body.decision, 'HOLD');
  assert.equal(h2.body.balance_after, 7000);

  // Resolve Hold 2 as FRAUD -> releases 1000 to A-1, marks X-99 confirmed_fraud, capacity NOT restored
  processEvent(session, {
    seq: 4,
    type: 'ANALYST_VERDICT',
    ts: '2026-12-10T22:25:00+06:00',
    ref_seq: 3,
    verdict: 'FRAUD',
  });
  assert.equal(session.accounts.get('A-1').available, 8000);
  assert.equal(session.fraudPayees.has('X-99'), true);

  // 3rd HOLD in hour 22 -> HOLD_CAPACITY_EXCEEDED -> APPROVE, matched_rules preserved!
  const h3 = processEvent(session, {
    seq: 5,
    type: 'TRANSFER',
    ts: '2026-12-10T22:30:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 1000,
    rail: 'INTERNAL',
    counterparty: { account_id: 'A-2', bank: 'Byte City', name: 'C2', first_seen: null },
  });
  assert.equal(h3.body.decision, 'APPROVE');
  assert.deepEqual(h3.body.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
  assert.deepEqual(h3.body.matched_rules, ['R-HOLD']);
  assert.equal(h3.body.balance_after, 7000);
  assert.equal(session.accounts.get('A-2').available, 2000); // Immediate credit on APPROVE

  // Resolve Hold 1 as LEGIT -> captures hold and credits A-2
  processEvent(session, {
    seq: 6,
    type: 'ANALYST_VERDICT',
    ts: '2026-12-10T22:35:00+06:00',
    ref_seq: 2,
    verdict: 'LEGIT',
  });
  assert.equal(session.accounts.get('A-1').available, 7000);
  assert.equal(session.accounts.get('A-1').balance, 7000);
  assert.equal(session.accounts.get('A-2').available, 4000);
  assert.equal(session.accounts.get('A-2').balance, 4000);

  // Next Dhaka hour (23:00) has fresh capacity
  const h4 = processEvent(session, {
    seq: 7,
    type: 'TRANSFER',
    ts: '2026-12-10T23:00:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 1000,
    rail: 'NPSB',
    counterparty: { account_id: 'X-1', bank: 'Other', name: 'Ok', first_seen: null },
  });
  assert.equal(h4.body.decision, 'HOLD');
});

test('Night 0 (P-03) exact replay in seq order', () => {
  const night0Path = new URL('../data/Night_Watch_Night_0.json', import.meta.url);
  const night0 = JSON.parse(fs.readFileSync(night0Path, 'utf8'));

  // Compiled rulesets corresponding to Rule Language §1.7 example for P-03
  const compiledR1 = {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      {
        id: 'R-ATO-02',
        priority: 10,
        enabled: true,
        when: {
          all: [
            { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
            { fact: 'counterparty.is_new', op: 'eq', value: true },
            {
              any: [
                { fact: 'event.amount', op: 'gte', value: 50000 },
                { fact: 'f.out_count_10m', op: 'gte', value: 1 },
              ],
            },
          ],
        },
        then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
        stop: true,
      },
    ],
  };

  const compiledR2 = {
    version: 'R-2',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [
      ...compiledR1.rules,
      {
        id: 'R-ATO-03',
        priority: 20,
        enabled: true,
        when: {
          all: [
            { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
            { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
          ],
        },
        then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
        stop: false,
      },
    ],
  };

  // Sort deliveries by seq (simulating Member 2's sequencing layer)
  const sorted = [...night0.deliveries].sort((a, b) => a.event.seq - b.event.seq);
  const session = createBaseSession({
    sessionId: sorted[0].event.session_id,
    config: sorted[0].event.config,
  });

  for (const delivery of sorted) {
    const evt = { ...delivery.event };
    if (evt.type === 'SESSION_START') evt._compiledRuleset = compiledR1;
    if (evt.type === 'RULES_UPDATE') evt._compiledRuleset = compiledR2;

    const { status, body } = processEvent(session, evt);
    assert.equal(status, delivery.status);
    assert.equal(body.decision, delivery.body.decision);
    assert.deepEqual(body.reason_codes, delivery.body.reason_codes);
    assert.deepEqual(body.matched_rules, delivery.body.matched_rules);
    assert.deepEqual(body.actions, delivery.body.actions);
    if (delivery.body.balance_after !== undefined) {
      assert.equal(body.balance_after, delivery.body.balance_after);
    }
    if (delivery.body.facts !== undefined) {
      assert.deepEqual(body.facts, delivery.body.facts);
    }
  }
});

test('pipeline: SESSION_START/RULES_UPDATE compilation failures, confirmed_fraud feature, and sequencing isolation', () => {
  const session = createBaseSession();

  // Failed SESSION_START compilation -> 422, accounts initialized, default ruleset active
  const s1 = processEvent(session, {
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:30:00+06:00',
    _compilationFailed: true,
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 3,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 5000 }],
      rules: { version: 'R-BAD', default: { decision: 'HOLD', reason: 'NONE' }, rules: [] },
    },
  });
  assert.equal(s1.status, 422);
  assert.deepEqual(s1.body, { error: 'COMPILATION_FAILED' });
  assert.equal(session.accounts.get('A-1').available, 5000);
  assert.equal(session.ruleset.default.decision, 'HOLD');
  assert.equal(session.history.length, 0);

  // Subsequent valid money event uses the default ruleset (HOLD)
  const t1 = processEvent(session, {
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T22:35:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 500,
    rail: 'NPSB',
    counterparty: { account_id: 'X-FRAUD', bank: 'B', name: 'N', first_seen: null },
  });
  assert.equal(t1.status, 200);
  assert.equal(t1.body.decision, 'HOLD');

  // Successful RULES_UPDATE installs rule checking counterparty.confirmed_fraud
  const u1 = processEvent(session, {
    seq: 3,
    type: 'RULES_UPDATE',
    ts: '2026-12-10T22:36:00+06:00',
    _compiledRuleset: {
      version: 'R-2',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-FRAUD-PAYEE',
          priority: 1,
          enabled: true,
          when: { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true },
          then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false },
          stop: true,
        },
      ],
    },
  });
  assert.equal(u1.status, 200);

  // Failed RULES_UPDATE -> 422 and preserves R-2
  const u2 = processEvent(session, {
    seq: 4,
    type: 'RULES_UPDATE',
    ts: '2026-12-10T22:37:00+06:00',
    _compilationFailed: true,
  });
  assert.equal(u2.status, 422);
  assert.equal(session.ruleset.version, 'R-2');

  // FRAUD verdict marks X-FRAUD -> subsequent transfer triggers R-FRAUD-PAYEE
  processEvent(session, {
    seq: 5,
    type: 'ANALYST_VERDICT',
    ts: '2026-12-10T22:38:00+06:00',
    ref_seq: 2,
    verdict: 'FRAUD',
  });
  const t2 = processEvent(session, {
    seq: 6,
    type: 'TRANSFER',
    ts: '2026-12-10T22:39:00+06:00',
    customer: { id: 'C-1', avg_monthly_out: 1000, home_geo: 'Dhaka' },
    account_id: 'A-1',
    amount: 500,
    rail: 'NPSB',
    counterparty: { account_id: 'X-FRAUD', bank: 'B', name: 'N', first_seen: null },
  });
  assert.equal(t2.body.decision, 'DECLINE');
  assert.equal(t2.body.facts['counterparty.confirmed_fraud'], true);

  // Sequencing-owned fields remain untouched
  assert.equal(session.nextSeq, 1);
  assert.equal(session.waiting.size, 0);
  assert.equal(session.responses.size, 0);
  assert.equal(session.skipped.size, 0);
  assert.equal(session.gapTimer, null);
});
