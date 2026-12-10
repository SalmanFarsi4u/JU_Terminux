// Spec conformance for src/features.js: every feature and built-in fact of the official keyword table
// (Rule Language section 2). The ORACLE below re-encodes each table row independently (types, key, filter,
// window, current-event rule, empty value) and is compared with the implementation on random nights,
// including timestamps exactly on the window boundaries. No mocks, no LLM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFacts, resolveFact, isReportableFactKeyword } from '../src/features.js';

const OUT = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const EPOCH = Date.parse('2026-12-10T20:00:00+06:00') / 1000;

// ---- oracle: one entry per row of the keyword table --------------------------------------------
// t: event types, k: key path shared with the current event, w: window minutes (absent = "latest"),
// c: current event also counts, agg: count|sum|max|distinct|latest|mins, v: value path, f: filter
const gt = (n) => (e) => typeof e.amount === 'number' && e.amount >= n;
const le = (n) => (e) => typeof e.amount === 'number' && e.amount <= n;
const failed = (e) => e.success === false;
const ok = (e) => e.success === true;
const SPEC = {
  'f.agents_90m': { t: ['MFS_CASHOUT'], k: 'account_id', w: 90, c: 1, agg: 'distinct', v: 'agent_id' },
  'f.bills_20m': { t: ['BILL_PAY'], k: 'account_id', w: 20, agg: 'count' },
  'f.card_30m': { t: ['CARD_TXN'], k: 'card_id', w: 30, agg: 'count' },
  'f.card_cnt_5m': { t: ['CARD_TXN'], k: 'card_id', w: 5, agg: 'count' },
  'f.card_count_10m': { t: ['CARD_TXN'], k: 'card_id', w: 10, agg: 'count' },
  'f.card_max_120m': { t: ['CARD_TXN'], k: 'card_id', w: 120, c: 1, agg: 'max', v: 'amount' },
  'f.card_max_30m': { t: ['CARD_TXN'], k: 'card_id', w: 30, agg: 'max', v: 'amount' },
  'f.card_txn_15m': { t: ['CARD_TXN'], k: 'card_id', w: 15, agg: 'count' },
  'f.cash_count_60m': { t: ['MFS_CASHOUT'], k: 'customer.id', w: 60, agg: 'count' },
  'f.cash_max_45m': { t: ['MFS_CASHOUT'], k: 'account_id', w: 45, agg: 'max', v: 'amount' },
  'f.cashouts_10m': { t: ['MFS_CASHOUT'], k: 'account_id', w: 10, agg: 'count' },
  'f.cp_senders_30m': { t: ['TRANSFER'], k: 'counterparty.account_id', w: 30, c: 1, agg: 'distinct', v: 'account_id' },
  'f.cust_amt_60m': { t: ['TRANSFER', 'LOGIN'], k: 'customer.id', w: 60, agg: 'sum', v: 'amount' },
  'f.dev_big_60m': { t: ['TRANSFER', 'MFS_CASHOUT'], k: 'device_id', w: 60, agg: 'count', f: gt(10000) },
  'f.dev_fail_30m': { t: ['LOGIN'], k: 'device_id', w: 30, agg: 'count', f: failed },
  'f.dev_people_60m': { t: ['LOGIN', 'TRANSFER'], k: 'device_id', w: 60, agg: 'distinct', v: 'customer.id' },
  'f.devices_60m': { t: ['LOGIN'], k: 'customer.id', w: 60, agg: 'distinct', v: 'device_id' },
  'f.failed_25m': { t: ['LOGIN'], k: 'customer.id', w: 25, agg: 'count', f: failed },
  'f.last_memo': { t: ['TRANSFER'], k: 'account_id', agg: 'latest', v: 'memo' },
  'f.last_out_memo': { t: ['TRANSFER', 'MFS_CASHOUT'], k: 'account_id', agg: 'latest', v: 'memo' },
  'f.last_reset_method': { t: ['PASSWORD_RESET'], k: 'customer.id', agg: 'latest', v: 'method' },
  'f.mins_since_device_change': { t: ['DEVICE_CHANGE'], k: 'customer.id', agg: 'mins' },
  'f.mins_since_fail': { t: ['LOGIN'], k: 'customer.id', agg: 'mins', f: failed },
  'f.mins_since_login': { t: ['LOGIN'], k: 'customer.id', agg: 'mins', f: ok },
  'f.mins_since_out': { t: OUT, k: 'account_id', agg: 'mins' },
  'f.mins_since_reset': { t: ['PASSWORD_RESET'], k: 'customer.id', agg: 'mins' },
  'f.mins_since_sim_swap': { t: ['SIM_SWAP'], k: 'customer.id', agg: 'mins' },
  'f.new_device': { t: ['DEVICE_CHANGE'], k: 'customer.id', agg: 'latest', v: 'new_device_id' },
  'f.out_cnt_60m': { t: OUT, k: 'account_id', w: 60, agg: 'count' },
  'f.out_new_sum_90m': { t: ['TRANSFER'], k: 'account_id', w: 90, agg: 'sum', v: 'amount', f: (e) => e.counterparty?.first_seen == null },
  'f.out_sum_30m_inc': { t: OUT, k: 'account_id', w: 30, c: 1, agg: 'sum', v: 'amount' },
  'f.payers_60m': { t: ['TRANSFER'], k: 'counterparty.account_id', w: 60, agg: 'distinct', v: 'account_id' },
  'f.senders_15m': { t: ['TRANSFER'], k: 'counterparty.account_id', w: 15, c: 1, agg: 'distinct', v: 'account_id' },
  'f.senders_to_cp_60m': { t: ['TRANSFER'], k: 'counterparty.account_id', w: 60, c: 1, agg: 'distinct', v: 'account_id' },
  'f.small_card_10m': { t: ['CARD_TXN'], k: 'card_id', w: 10, agg: 'count', f: le(100) },
  'f.tr_max_60m': { t: ['TRANSFER'], k: 'account_id', w: 60, agg: 'max', v: 'amount' },
};
for (const n of [20, 30, 45, 60]) SPEC[`f.failed_logins_${n}m`] = { t: ['LOGIN'], k: 'customer.id', w: n, agg: 'count', f: failed };
for (const n of [10, 15, 20, 25, 30]) SPEC[`f.out_count_${n}m`] = { t: OUT, k: 'account_id', w: n, agg: 'count' };
for (const n of [15, 30, 60, 90]) SPEC[`f.out_sum_${n}m`] = { t: OUT, k: 'account_id', w: n, agg: 'sum', v: 'amount' };

const get = (o, path) => {
  let cur = o;
  for (const p of path.split('.')) { if (cur == null || typeof cur !== 'object') return undefined; cur = cur[p]; }
  return cur == null ? undefined : cur;
};
const tsOf = (e) => Date.parse(e.ts) / 1000;

function oracle(name, history, cur) {
  const s = SPEC[name];
  const key = get(cur, s.k);
  if (key === undefined) return null;
  const qualifies = (e) => s.t.includes(e.type) && get(e, s.k) === key && (!s.f || s.f(e));
  const t = tsOf(cur);
  if (s.agg === 'latest' || s.agg === 'mins') {
    const prior = history.filter(qualifies);
    if (prior.length === 0) return null;
    const last = prior.reduce((a, b) => (tsOf(b) >= tsOf(a) ? b : a));
    if (s.agg === 'mins') return Math.floor((t - tsOf(last)) / 60);
    const v = get(last, s.v);
    return v === undefined ? null : v;
  }
  const pool = history.filter((e) => qualifies(e) && tsOf(e) >= t - s.w * 60 && tsOf(e) <= t);
  if (s.c && qualifies(cur)) pool.push(cur);
  const vals = s.v ? pool.map((e) => get(e, s.v)).filter((v) => v !== undefined) : [];
  switch (s.agg) {
    case 'count': return pool.length;
    case 'sum': return vals.filter((v) => typeof v === 'number').reduce((a, b) => a + b, 0);
    case 'max': { const n = vals.filter((v) => typeof v === 'number'); return n.length ? Math.max(...n) : null; }
    case 'distinct': return new Set(vals.map((v) => `${typeof v}:${v}`)).size;
    default: throw new Error('bad agg');
  }
}

// ---- random nights ----------------------------------------------------------------------------
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const TYPES = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY', 'LOGIN', 'SIM_SWAP', 'DEVICE_CHANGE', 'PASSWORD_RESET', 'BENEFICIARY_ADD', 'SALARY_CREDIT'];
const GAPS = [1, 60, 60, 120, 300, 300, 600, 600, 601, 599, 900, 1200, 1500, 1800, 2700, 3600, 5400, 7200];
const iso = (sec) => {
  const d = new Date((EPOCH + sec + 6 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+06:00`;
};
function makeEvent(type, sec, seq) {
  const cust = pick(['C-1', 'C-2']);
  const e = { session_id: 'S', seq, type, ts: iso(sec), customer: { id: cust, avg_monthly_out: 1000, home_geo: 'Dhaka' } };
  const acct = cust === 'C-1' ? 'A-1' : 'A-2';
  const amount = pick([50, 100, 101, 9999, 10000, 10001, 30000]);
  if (['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY', 'SALARY_CREDIT'].includes(type)) { e.account_id = acct; e.amount = amount; }
  if (type === 'TRANSFER' || type === 'LOGIN' || type === 'PASSWORD_RESET') e.device_id = pick(['D-1', 'D-2']);
  if (type === 'TRANSFER') {
    e.counterparty = { account_id: pick(['X-1', 'X-2']), first_seen: pick([null, '2026-11-01']) };
    const m = pick(['a', 'b', '', null, undefined]); if (m !== undefined) e.memo = m;
  }
  if (type === 'MFS_CASHOUT') { e.agent_id = pick(['G-1', 'G-2', 'G-3']); const m = pick(['c', null, undefined]); if (m !== undefined) e.memo = m; }
  if (type === 'CARD_TXN') { e.card_id = pick(['K-1', 'K-2']); }
  if (type === 'LOGIN') e.success = pick([true, false, false]);
  if (type === 'PASSWORD_RESET') { const m = pick(['SMS_OTP', 'CALL_CENTER', null]); if (m !== null) e.method = m; }
  if (type === 'DEVICE_CHANGE') { e.old_device_id = 'D-1'; const n = pick(['D-2', null]); if (n !== null) e.new_device_id = n; }
  return e;
}
function makeNight() {
  const history = []; let sec = 0;
  const n = 5 + Math.floor(rnd() * 35);
  for (let i = 0; i < n; i += 1) {
    sec += pick(GAPS);
    const e = makeEvent(pick(TYPES), sec, i + 2);
    history.push({ ...e, _tsMs: tsOf(e) * 1000 });
  }
  sec += pick(GAPS);
  const cur = makeEvent(pick(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']), sec, n + 2);
  return { history, cur };
}

test('every feature of the official keyword table exists in the implementation (49 features)', () => {
  assert.equal(Object.keys(SPEC).length, 49);
  for (const name of Object.keys(SPEC)) assert.ok(isReportableFactKeyword(name), `missing ${name}`);
});

test('implementation equals the independent oracle on 600 random nights x 49 features', () => {
  const names = Object.keys(SPEC);
  const mismatches = [];
  for (let i = 0; i < 600; i += 1) {
    const { history, cur } = makeNight();
    const session = { history, accounts: new Map(), fraudPayees: new Set() };
    const got = computeFacts(names, cur, session);
    for (const name of names) {
      const want = oracle(name, history, cur);
      if (got[name] !== want) mismatches.push(`${name}: got ${JSON.stringify(got[name])} want ${JSON.stringify(want)} (night ${i}, cur ${cur.type} ${cur.ts})`);
    }
  }
  assert.deepEqual(mismatches.slice(0, 10), []);
});

test('null vs zero: absent key on the current event gives null; no qualifying events gives the table default', () => {
  const session = { history: [], accounts: new Map(), fraudPayees: new Set() };
  const transfer = { type: 'TRANSFER', ts: iso(100), customer: { id: 'C-1' }, account_id: 'A-1', amount: 5, device_id: 'D-1', counterparty: { account_id: 'X-1', first_seen: null } };
  const f = computeFacts(['f.card_30m', 'f.bills_20m', 'f.card_max_30m', 'f.agents_90m', 'f.senders_15m', 'f.mins_since_sim_swap', 'f.last_memo'], transfer, session);
  assert.equal(f['f.card_30m'], null, 'TRANSFER has no card_id: feature is missing');
  assert.equal(f['f.bills_20m'], 0, 'account key exists, nothing counted: 0');
  assert.equal(f['f.card_max_30m'], null);
  assert.equal(f['f.agents_90m'], 0, 'key is account_id (present); the current TRANSFER is not a cash-out, so nothing counts');
  assert.equal(f['f.senders_15m'], 1, 'current transfer counts itself: 1 distinct sender');
  assert.equal(f['f.mins_since_sim_swap'], null, 'no SIM swap in history: missing');
  assert.equal(f['f.last_memo'], null, 'no earlier transfer: missing');
});

test('window boundaries: both ends included; one second outside is excluded', () => {
  const mk = (sec) => { const e = { type: 'BILL_PAY', ts: iso(sec), customer: { id: 'C' }, account_id: 'A-1', amount: 1 }; return { ...e, _tsMs: tsOf(e) * 1000 }; };
  const cur = { type: 'MFS_CASHOUT', ts: iso(1200), customer: { id: 'C' }, account_id: 'A-1', amount: 1, agent_id: 'G' };
  const history = [mk(0), mk(1), mk(1199)]; // bills_20m window is [0, 1200] seconds: all three inside
  assert.equal(computeFacts(['f.bills_20m'], cur, { history })['f.bills_20m'], 3);
  const cur2 = { ...cur, ts: iso(1201) }; // now the event at 0 is 1201 s old: outside
  assert.equal(computeFacts(['f.bills_20m'], cur2, { history })['f.bills_20m'], 2);
});

test('distinct values are type-sensitive (1 and "1" differ) and f.last_memo reads only the LATEST transfer', () => {
  const mk = (sec, extra) => { const e = { type: 'MFS_CASHOUT', ts: iso(sec), customer: { id: 'C' }, account_id: 'A-1', amount: 1, ...extra }; return { ...e, _tsMs: tsOf(e) * 1000 }; };
  const cur = { type: 'MFS_CASHOUT', ts: iso(600), customer: { id: 'C' }, account_id: 'A-1', amount: 1, agent_id: 1 };
  const f = computeFacts(['f.agents_90m'], cur, { history: [mk(60, { agent_id: '1' })] });
  assert.equal(f['f.agents_90m'], 2);
  const tr = (sec, memo) => { const e = { type: 'TRANSFER', ts: iso(sec), customer: { id: 'C' }, account_id: 'A-1', amount: 1, ...(memo === undefined ? {} : { memo }) }; return { ...e, _tsMs: tsOf(e) * 1000 }; };
  const cur2 = { type: 'TRANSFER', ts: iso(600), customer: { id: 'C' }, account_id: 'A-1', amount: 1 };
  const withMemoThenNone = computeFacts(['f.last_memo'], cur2, { history: [tr(60, 'old memo'), tr(120)] });
  assert.equal(withMemoThenNone['f.last_memo'], null, 'latest transfer has no memo: missing, not the older memo');
});

test('built-in facts (all 8): values and applicability', () => {
  const session = { history: [], accounts: new Map([['A-1', { available: 1234 }]]), fraudPayees: new Set(['X-9']) };
  const ben = { type: 'BENEFICIARY_ADD', ts: iso(0), customer: { id: 'C-1' }, beneficiary: { account_id: 'X-1' } };
  session.history.push({ ...ben, _tsMs: tsOf(ben) * 1000 });
  const t = { type: 'TRANSFER', ts: '2026-12-10T23:30:00+06:00', customer: { id: 'C-1', avg_monthly_out: 3, home_geo: 'Dhaka' }, account_id: 'A-1', amount: 100, geo: 'Dhaka', counterparty: { account_id: 'X-1', first_seen: '2026-12-08' } };
  const v = (k, e = t) => resolveFact(k, e, session);
  assert.equal(v('account.balance'), 1234);
  assert.equal(v('txn.hour'), 23);
  assert.equal(v('txn.geo_is_home'), true);
  assert.equal(v('txn.amount_pct_of_monthly_avg'), 3333); // floor(100*100/3)
  assert.equal(v('counterparty.is_new'), false);
  assert.equal(v('counterparty.first_seen_days'), 2);
  assert.equal(v('counterparty.confirmed_fraud'), false);
  assert.equal(v('counterparty.mins_since_beneficiary_add'), Math.floor((Date.parse(t.ts) / 1000 - tsOf(ben)) / 60));
  const fraud = { ...t, counterparty: { account_id: 'X-9', first_seen: null } };
  assert.equal(v('counterparty.confirmed_fraud', fraud), true);
  assert.equal(v('counterparty.first_seen_days', fraud), null, 'first_seen null: missing');
  assert.equal(v('counterparty.mins_since_beneficiary_add', fraud), null, 'never added: missing');
  const card = { type: 'CARD_TXN', ts: t.ts, customer: t.customer, account_id: 'A-1', amount: 5 };
  assert.equal(v('txn.geo_is_home', card), null, 'no geo on a card payment: missing');
  assert.equal(v('counterparty.is_new', card), null, 'transfers only');
  assert.equal(v('txn.amount_pct_of_monthly_avg', { ...t, customer: { ...t.customer, avg_monthly_out: 0 } }), 10000, 'max(1, 0) = 1');
  const login = { type: 'LOGIN', ts: t.ts, customer: t.customer };
  assert.equal(v('account.balance', login), null, 'money-out only');
  assert.equal(v('txn.hour', login), null, 'money-out only');
});
