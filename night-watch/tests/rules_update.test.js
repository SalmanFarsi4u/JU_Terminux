// RULES_UPDATE / SESSION_START behaviour through the REAL session, sequencing, processor, pipeline, engine and
// features modules. The compiler is MOCKED (a stub that succeeds or fails on demand) so success/failure paths are
// controlled; real-LLM compilation is covered by tests/compiler.live.test.js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSession, getSession, removeSession } from '../src/session.js';
import { submitEvent } from '../src/sequencing.js';
import { createProcessor } from '../src/processor.js';

const NONE = { decision: 'APPROVE', reason: 'NONE' };
const rule = (id, when, then, stop = false) => ({ id, priority: 10, enabled: true, when, then, stop });
const compiled = (version, rules, def = NONE) => ({ version, default: def, rules, factNames: new Set() });
// the stub looks at rules.version: "BAD*" fails, anything else succeeds with the ruleset registered below
const REGISTRY = {};
const stubCompile = async (rules, opts) => {
  calls.push({ version: rules?.version, previous: opts.previousRuleset?.version });
  if (String(rules?.version).startsWith('BAD')) return { ok: false, status: 422, body: { error: 'COMPILATION_FAILED' }, ruleset: opts.previousRuleset };
  return { ok: true, status: 200, ruleset: REGISTRY[rules.version] };
};
const calls = [];
const processor = createProcessor({ compile: stubCompile });
const ids = [];

const T0 = Date.parse('2026-12-10T22:30:00+06:00');
const iso = (min) => new Date(T0 + min * 60000 + 6 * 3600000).toISOString().replace(/\.\d+Z$/, '+06:00');
const cust = { id: 'C-1', segment: 'GENERAL', age_band: '26-35', account_age_days: 9, last_active_days: 1, avg_monthly_out: 50000, home_geo: 'Dhaka' };
function night(id, startVersion) {
  ids.push(id);
  const start = { session_id: id, seq: 1, type: 'SESSION_START', ts: iso(0), received_at: iso(0), config: {
    night_start: iso(0), night_end: iso(300), hold_capacity_per_hour: 5, gap_timeout_ms: 200,
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }], rules: { version: startVersion, default: NONE, rules: [] } } };
  const session = createSession(start);
  const send = (event) => submitEvent(session, { session_id: id, received_at: event.ts, ...event }, processor);
  return { session, start, send };
}
const update = (id, seq, min, version) => ({ session_id: id, seq, type: 'RULES_UPDATE', ts: iso(min), rules: { version, default: NONE, rules: [] } });
const transfer = (id, seq, min, amount = 1000) => ({ session_id: id, seq, type: 'TRANSFER', ts: iso(min), customer: cust, account_id: 'A-1', amount, rail: 'NPSB', device_id: 'D-1', geo: 'Dhaka',
  counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: '2026-11-01' } });
after(() => ids.forEach((i) => removeSession(i)));

REGISTRY.V1 = compiled('V1', [rule('R1', { fact: 'f.out_count_10m', op: 'gte', value: 1 }, { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false })]);
REGISTRY.V2 = compiled('V2', [rule('R2', { fact: 'f.out_cnt_60m', op: 'gte', value: 2 }, { decision: 'HOLD', reason: 'MULE_ACTIVITY' })]);

test('a valid RULES_UPDATE replaces the ruleset; history from before the update is visible to the new rule; the update takes its seq', async () => {
  const n = night('RU-1', 'V1');
  assert.equal((await n.send(n.start)).status, 200);
  const t2 = await n.send(transfer('RU-1', 2, 1));
  assert.equal(t2.body.decision, 'APPROVE');
  assert.deepEqual(t2.body.facts, { 'f.out_count_10m': 0 });
  const t3 = await n.send(transfer('RU-1', 3, 2));
  assert.equal(t3.body.decision, 'DECLINE'); assert.deepEqual(t3.body.matched_rules, ['R1']);
  assert.equal(t3.body.facts['f.out_count_10m'], 1, 'the approved seq 2 is in history');

  const u = await n.send(update('RU-1', 4, 3, 'V2'));
  assert.deepEqual(u, { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } });
  assert.equal(n.session.nextSeq, 5, 'seq 4 consumed');

  const t5 = await n.send(transfer('RU-1', 5, 4));
  assert.equal(t5.body.decision, 'HOLD'); assert.deepEqual(t5.body.matched_rules, ['R2']);
  assert.deepEqual(t5.body.facts, { 'f.out_cnt_60m': 2 }, 'only V2 facts; counts seq 2 (approved) and seq 3 (declined) from before the update');
  assert.equal(t5.body.balance_after, 100000 - 1000 - 1000, 'HOLD reserves the amount');
});

test('duplicates return the ORIGINAL stored response even after the rules changed', async () => {
  const n = night('RU-2', 'V1');
  await n.send(n.start);
  const first = await n.send(transfer('RU-2', 2, 1));
  const upd = await n.send(update('RU-2', 3, 2, 'V2'));
  const dupUpdate = await n.send(update('RU-2', 3, 2, 'V2'));
  assert.deepEqual(dupUpdate, upd);
  const dupTransfer = await n.send(transfer('RU-2', 2, 1));
  assert.deepEqual(dupTransfer, first, 'seq 2 was answered under V1: still the V1 answer');
  assert.deepEqual(n.session.history.map((h) => h.seq), [1, 2, 3], 'no event processed twice: each seq is in history exactly once');
});

test('an invalid RULES_UPDATE answers 422, keeps the previous ruleset, consumes its seq, and a duplicate gets the same 422', async () => {
  const n = night('RU-3', 'V1');
  await n.send(n.start);
  await n.send(transfer('RU-3', 2, 1));
  const bad = await n.send(update('RU-3', 3, 2, 'BAD-1'));
  assert.deepEqual(bad, { status: 422, body: { error: 'COMPILATION_FAILED' } });
  assert.equal(n.session.nextSeq, 4, 'the failed update still takes its seq');
  assert.equal(n.session.ruleset.version, 'V1', 'previous ruleset stays in force');
  assert.deepEqual(await n.send(update('RU-3', 3, 2, 'BAD-1')), bad, 'duplicate => same stored 422');
  assert.deepEqual(calls.filter((c) => c.version === 'BAD-1').length, 1, 'duplicate is not recompiled');
  const t4 = await n.send(transfer('RU-3', 4, 3));
  assert.equal(t4.body.decision, 'DECLINE'); assert.deepEqual(t4.body.matched_rules, ['R1'], 'V1 still decides');
});

test('a failed SESSION_START: the night exists with its accounts but no rules; the default applies', async () => {
  const n = night('RU-4', 'BAD-START');
  const res = await n.send(n.start);
  assert.deepEqual(res, { status: 422, body: { error: 'COMPILATION_FAILED' } });
  assert.equal(getSession('RU-4').accounts.get('A-1').available, 100000);
  const t = await n.send(transfer('RU-4', 2, 1));
  assert.equal(t.body.decision, 'APPROVE'); assert.deepEqual(t.body.matched_rules, []); assert.deepEqual(t.body.reason_codes, ['NONE']);
  assert.deepEqual(t.body.facts, {}, 'no rules read any fact');
  assert.deepEqual(await n.send(n.start), res, 'duplicate SESSION_START => same 422');
});

test('a RULES_UPDATE is compiled when it is SERVED in seq order, not when it arrives early', async () => {
  const n = night('RU-5', 'V1');
  await n.send(n.start);
  const early = n.send(update('RU-5', 3, 2, 'V2'));   // arrives before seq 2
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(n.session.ruleset.version, 'V1', 'V1 still in force while seq 2 is missing');
  const t2 = await n.send(transfer('RU-5', 2, 1));
  assert.equal(t2.body.decision, 'APPROVE', 'seq 2 evaluated under V1');
  assert.equal((await early).status, 200);
  assert.equal(n.session.ruleset.version, 'V2');
});
