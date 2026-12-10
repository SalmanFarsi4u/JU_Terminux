// Rule-engine conformance to Rule Language 1.2-1.5 and Problem Statement 8.2 / 10.2. Pure JS, no mocks, no LLM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRules, evaluateCondition } from '../src/engine.js';

const session = () => ({ history: [], accounts: new Map([['A-1', { available: 500 }]]), fraudPayees: new Set() });
const ev = (extra = {}) => ({ type: 'TRANSFER', ts: '2026-12-10T23:00:00+06:00', customer: { id: 'C-1', segment: 'GENERAL', avg_monthly_out: 1000, home_geo: 'Dhaka' }, account_id: 'A-1', amount: 100, rail: 'NPSB', geo: 'Dhaka', memo: 'Cash', counterparty: { account_id: 'X-1', first_seen: null }, ...extra });
const R = (id, priority, when, then, stop = false, enabled = true) => ({ id, priority, enabled, when, then, stop });
const ALWAYS = { all: [] };
const leaf = (fact, op, value) => ({ fact, op, value });
const set = (rules, def = { decision: 'APPROVE', reason: 'NONE' }) => ({ version: 'T', default: def, rules });
const run = (rules, e = ev(), def) => evaluateRules(set(rules, def), e, session());

test('priority: lower first; ties by id in ascending code-point order', () => {
  const r = run([
    R('B', 20, ALWAYS, { decision: 'HOLD', reason: 'NONE' }), R('R-2', 10, ALWAYS, { decision: 'HOLD', reason: 'NONE' }),
    R('R-10', 10, ALWAYS, { decision: 'HOLD', reason: 'NONE' }), R('a', 10, ALWAYS, { decision: 'HOLD', reason: 'NONE' }),
    R('R-1', 5, ALWAYS, { decision: 'HOLD', reason: 'NONE' }),
  ]);
  assert.deepEqual(r.matched_rules, ['R-1', 'R-10', 'R-2', 'a', 'B'], '"R-10" < "R-2" and uppercase < lowercase by code point');
});

test('stop: a matching stop rule ends evaluation; a NON-matching stop rule has no effect', () => {
  const r = run([R('A', 1, leaf('event.amount', 'gt', 1e6), { decision: 'DECLINE', reason: 'NONE' }, true), R('B', 2, ALWAYS, { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, true), R('C', 3, ALWAYS, { decision: 'HOLD', reason: 'NONE' })]);
  assert.deepEqual(r.matched_rules, ['B']);
  assert.equal(r.decision, 'HOLD');
});

test('disabled rules are skipped completely: not matched, and their facts are not reported', () => {
  const r = run([R('OFF', 1, leaf('f.out_count_10m', 'gte', 0), { decision: 'DECLINE', reason: 'NONE' }, true, false), R('ON', 2, leaf('f.out_cnt_60m', 'gte', 0), { decision: 'HOLD', reason: 'NONE' })]);
  assert.deepEqual(r.matched_rules, ['ON']);
  assert.deepEqual(Object.keys(r.facts), ['f.out_cnt_60m']);
});

test('facts: every non-event fact read by an enabled rule is reported, even when an earlier stop rule short-circuits; event.* is not', () => {
  const r = run([R('A', 1, ALWAYS, { decision: 'DECLINE', reason: 'NONE' }, true), R('B', 2, { all: [leaf('f.out_cnt_60m', 'gte', 1), leaf('account.balance', 'gte', 0), leaf('event.amount', 'gt', 0), leaf('unknown.risk', 'gt', 0)] }, { decision: 'HOLD', reason: 'NONE' })]);
  assert.deepEqual(r.matched_rules, ['A']);
  assert.deepEqual(r.facts, { 'f.out_cnt_60m': 0, 'account.balance': 500 });
});

test('missing facts: every operator is false except is_missing; not() turns false into true; unknown facts read as missing', () => {
  const e = ev({ memo: undefined });
  const t = (c) => evaluateCondition(c, (k) => (k === 'event.memo' ? undefined : k === 'f.x' ? null : 5));
  for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any']) assert.equal(t({ fact: 'event.memo', op, value: op === 'in' || op === 'not_in' || op === 'contains_any' ? ['a'] : 1 }), false, op);
  assert.equal(t({ fact: 'event.memo', op: 'is_missing' }), true);
  assert.equal(t({ fact: 'f.x', op: 'is_missing' }), true, 'null is missing');
  assert.equal(t({ not: { fact: 'event.memo', op: 'eq', value: 'a' } }), true);
  assert.equal(t({ not: { fact: 'event.memo', op: 'neq', value: 'a' } }), true, 'neq on a missing fact is false, so not() is true');
  assert.equal(t({ fact: 'f.y', op: 'is_missing' }), false, 'present fact');
  assert.ok(e);
});

test('strict types and operator semantics (Rule Language 1.4)', () => {
  const v = (fact, op, value, val) => evaluateCondition({ fact, op, value }, () => val);
  assert.equal(v('f', 'eq', 1, true), false, 'boolean is not the number 1');
  assert.equal(v('f', 'eq', true, 1), false);
  assert.equal(v('f', 'eq', '1', 1), false);
  assert.equal(v('f', 'eq', 'Cash', 'cash'), false, 'case-sensitive');
  assert.equal(v('f', 'eq', 'a', 'a '), false, 'no trimming');
  assert.equal(v('f', 'neq', 'a', 'b'), true);
  assert.equal(v('f', 'neq', 'a', 1), false, 'neq with a different type is false');
  assert.equal(v('f', 'gt', 1, true), false, 'booleans are not numbers');
  assert.equal(v('f', 'gte', 5, 5), true); assert.equal(v('f', 'lte', 5, 5), true); assert.equal(v('f', 'gt', 5, 5), false); assert.equal(v('f', 'lt', 5, 5), false);
  assert.equal(v('f', 'gt', 4_000_000_000, 5_000_000_000), true, '>32-bit');
  assert.equal(v('f', 'in', [], 'a'), false, 'empty in is false'); assert.equal(v('f', 'not_in', [], 'a'), true, 'empty not_in is true');
  assert.equal(v('f', 'in', ['1'], 1), false, 'element of a different type never equals');
  assert.equal(v('f', 'not_in', ['1'], 1), true);
  assert.equal(v('f', 'contains_any', ['CASH'], 'Pay in cash'), true, 'ignoring case');
  assert.equal(v('f', 'contains_any', [], 'x'), false);
  assert.equal(v('f', 'contains_any', [''], 'x'), true, 'empty string matches any present string');
  assert.equal(v('f', 'contains_any', ['x'], 5), false, 'non-string fact');
  assert.equal(v('f', 'contains_any', ['é'], 'CAFE\u0301'), true, 'NFC normalisation of both sides');
  assert.equal(evaluateCondition({ all: [] }, () => 1), true); assert.equal(evaluateCondition({ any: [] }, () => 1), false);
});

test('freeze: only when the final decision is DECLINE and a matched DECLINE rule has freeze:true', () => {
  const dec = (rules) => run(rules);
  assert.equal(dec([R('A', 1, ALWAYS, { decision: 'DECLINE', reason: 'NONE', freeze: true })]).freeze, true);
  assert.equal(dec([R('A', 1, ALWAYS, { decision: 'DECLINE', reason: 'NONE', freeze: false })]).freeze, false);
  assert.equal(dec([R('A', 1, ALWAYS, { decision: 'HOLD', reason: 'NONE' })]).freeze, false);
});

test('no matching rule: the ruleset default decides, no rules matched', () => {
  const r = run([R('A', 1, leaf('event.amount', 'gt', 1e9), { decision: 'DECLINE', reason: 'NONE' })], ev(), { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' });
  assert.deepEqual([r.decision, r.reason_codes, r.matched_rules], ['HOLD', ['ACCOUNT_TAKEOVER'], []]);
});
