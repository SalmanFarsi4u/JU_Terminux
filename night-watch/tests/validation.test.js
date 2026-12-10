// Tests for validate.js (pure, no server). Fixtures follow the field lists of problem statement sections 7.2-7.7.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseBody, validateEvent, validateAccounts, EVENT_TYPES } from '../src/validate.js';

const customer = () => ({
  id: 'C-1', segment: 'SALARIED', age_band: '26-35', account_age_days: 100,
  last_active_days: 1, avg_monthly_out: 0, home_geo: 'Dhaka',
});
const env = (type, seq = 2) => ({
  session_id: 'S-1', seq, type, ts: '2026-12-10T23:20:00+06:00', received_at: '2026-12-10T23:20:03+06:00',
});
const transfer = () => ({
  ...env('TRANSFER'), customer: customer(), account_id: 'A-1', amount: 15000, rail: 'NPSB',
  device_id: 'D-1', geo: 'Dhaka',
  counterparty: { account_id: 'X-1', bank: 'Eastern Bank', name: 'Rakib', first_seen: null },
});
// One valid example of every one of the 15 types.
const valid = {
  SESSION_START: () => ({
    ...env('SESSION_START', 1),
    config: {
      night_start: '2026-12-10T22:30:00+06:00', night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5, gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 80000 }], rules: { version: 'R-1' },
    },
  }),
  SESSION_END: () => env('SESSION_END'),
  RULES_UPDATE: () => ({ ...env('RULES_UPDATE'), rules: { version: 'R-2' } }),
  ANALYST_VERDICT: () => ({ ...env('ANALYST_VERDICT'), ref_seq: 3, verdict: 'FRAUD' }),
  BENEFICIARY_ADD: () => ({ ...env('BENEFICIARY_ADD'), customer: customer(), beneficiary: { account_id: 'X-1', bank: 'B', name: 'N' } }),
  BILL_PAY: () => ({ ...env('BILL_PAY'), customer: customer(), account_id: 'A-1', amount: 5, biller_category: 'ELECTRICITY' }),
  CARD_TXN: () => ({
    ...env('CARD_TXN'), customer: customer(), account_id: 'A-1', amount: 5, card_id: 'K-1',
    merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS',
  }),
  DEVICE_CHANGE: () => ({ ...env('DEVICE_CHANGE'), customer: customer(), old_device_id: 'D-1', new_device_id: 'D-2' }),
  LOGIN: () => ({ ...env('LOGIN'), customer: customer(), device_id: 'D-1', geo: 'Dhaka', success: false }),
  MFS_CASHOUT: () => ({ ...env('MFS_CASHOUT'), customer: customer(), account_id: 'A-1', amount: 5, agent_id: 'AG-1', geo: 'Dhaka' }),
  PASSWORD_RESET: () => ({ ...env('PASSWORD_RESET'), customer: customer(), device_id: 'D-1', method: 'SMS_OTP' }),
  REMITTANCE_IN: () => ({ ...env('REMITTANCE_IN'), customer: customer(), account_id: 'A-1', amount: 5, source_country: 'MY' }),
  SALARY_CREDIT: () => ({ ...env('SALARY_CREDIT'), customer: customer(), account_id: 'A-1', amount: 5, source: 'ACME' }),
  SIM_SWAP: () => ({ ...env('SIM_SWAP'), customer: customer() }),
  TRANSFER: transfer,
};

const code = (event) => { const r = validateEvent(event); return r.ok ? 'OK' : `${r.status} ${r.error}`; };

test('all 15 event types have a valid example that passes', () => {
  assert.equal(Object.keys(valid).length, 15);
  assert.deepEqual(Object.keys(valid).sort(), [...EVENT_TYPES].sort());
  for (const [type, make] of Object.entries(valid)) assert.equal(code(make()), 'OK', type);
});

test('every official Night 0 event passes validation', () => {
  const night = JSON.parse(readFileSync(new URL('../data/Night_Watch_Night_0.json', import.meta.url), 'utf8'));
  assert.ok(night.deliveries.length > 0);
  for (const d of night.deliveries) assert.equal(code(d.event), 'OK', `seq ${d.event.seq}`);
});

test('parseBody: malformed JSON and non-objects are MALFORMED_JSON', () => {
  for (const raw of ['', '{', 'not json', '[]', '[1]', '"x"', '5', 'null', 'true']) {
    const r = parseBody(raw);
    assert.equal(r.ok, false, raw);
    assert.equal(r.error, 'MALFORMED_JSON');
    assert.equal(r.status, 400);
  }
  assert.deepEqual(parseBody('{"a":1}'), { ok: true, value: { a: 1 } });
});

test('missing envelope fields are MISSING_FIELD', () => {
  for (const f of ['session_id', 'seq', 'type', 'ts', 'received_at']) {
    const e = valid.SIM_SWAP(); delete e[f];
    assert.equal(code(e), '400 MISSING_FIELD', f);
  }
});

test('null is treated as missing, not as a value', () => {
  const e = valid.TRANSFER(); e.amount = null;
  assert.equal(code(e), '400 MISSING_FIELD');
  const e2 = valid.TRANSFER(); e2.customer.home_geo = null;
  assert.equal(code(e2), '400 MISSING_FIELD');
  const e3 = valid.TRANSFER(); e3.counterparty = null;
  assert.equal(code(e3), '400 MISSING_FIELD');
});

test('missing type-specific and nested fields are MISSING_FIELD', () => {
  const cases = {
    TRANSFER: ['account_id', 'amount', 'rail', 'device_id', 'geo', 'counterparty', 'customer'],
    CARD_TXN: ['card_id', 'merchant', 'entry_mode'],
    MFS_CASHOUT: ['agent_id', 'geo'],
    BILL_PAY: ['biller_category'],
    LOGIN: ['success', 'device_id', 'geo'],
    ANALYST_VERDICT: ['ref_seq', 'verdict'],
    SESSION_START: ['config'],
    RULES_UPDATE: ['rules'],
    DEVICE_CHANGE: ['old_device_id', 'new_device_id'],
    PASSWORD_RESET: ['method', 'device_id'],
    BENEFICIARY_ADD: ['beneficiary'],
    SALARY_CREDIT: ['source'],
    REMITTANCE_IN: ['source_country'],
    SIM_SWAP: ['customer'],
  };
  for (const [type, fields] of Object.entries(cases)) {
    for (const f of fields) {
      const e = valid[type](); delete e[f];
      assert.equal(code(e), '400 MISSING_FIELD', `${type}.${f}`);
    }
  }
  const e = valid.TRANSFER(); delete e.counterparty.bank;
  assert.equal(code(e), '400 MISSING_FIELD');
  const e2 = valid.CARD_TXN(); delete e2.merchant.country;
  assert.equal(code(e2), '400 MISSING_FIELD');
  const e3 = valid.SIM_SWAP(); delete e3.customer.avg_monthly_out;
  assert.equal(code(e3), '400 MISSING_FIELD');
});

test('unknown event type is UNKNOWN_TYPE', () => {
  const e = valid.SIM_SWAP(); e.type = 'WIRE_TRANSFER';
  assert.equal(code(e), '400 UNKNOWN_TYPE');
  e.type = 'transfer'; // case matters
  assert.equal(code(e), '400 UNKNOWN_TYPE');
});

test('wrong types and impossible values are INVALID_FIELD', () => {
  const bad = (mutate, type = 'TRANSFER') => { const e = valid[type](); mutate(e); return code(e); };
  assert.equal(bad((e) => { e.amount = 0; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.amount = -5; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.amount = 10.5; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.amount = '100'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.amount = true; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.rail = 'SWIFT'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.seq = 'two'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.seq = 0; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.seq = 1.5; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.session_id = 7; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.type = 7; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.customer = 'C-1'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.customer.segment = 'VIP'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.customer.age_band = '70+'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.customer.avg_monthly_out = -1; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.counterparty.first_seen = 20261210; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.counterparty.first_seen = '2026-13-40'; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.memo = 123; }), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.success = 'yes'; }, 'LOGIN'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.success = 1; }, 'LOGIN'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.entry_mode = 'ATM'; }, 'CARD_TXN'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.verdict = 'MAYBE'; }, 'ANALYST_VERDICT'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.ref_seq = 'x'; }, 'ANALYST_VERDICT'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.rules = 'text'; }, 'RULES_UPDATE'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.config.accounts = 'A-1'; }, 'SESSION_START'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.config.accounts[0].balance = '80000'; }, 'SESSION_START'), '400 INVALID_FIELD');
  assert.equal(bad((e) => { e.config.gap_timeout_ms = 'fast'; }, 'SESSION_START'), '400 INVALID_FIELD');
});

test('timestamps: exact format YYYY-MM-DDTHH:MM:SS+06:00 and real dates only', () => {
  const badTs = ['2026-12-10 23:20:00+06:00', '2026-12-10T23:20:00Z', '2026-12-10T23:20:00+05:00',
    '2026-12-10T23:20:00.000+06:00', '2026-12-10T23:20+06:00', '2026-02-30T10:00:00+06:00',
    '2026-12-10T24:00:00+06:00', '2026-12-10T23:60:00+06:00', 'yesterday', 1765380000, ''];
  for (const v of badTs) {
    const e = valid.SIM_SWAP(); e.ts = v;
    assert.equal(code(e), '400 INVALID_FIELD', String(v));
    const e2 = valid.SIM_SWAP(); e2.received_at = v;
    assert.equal(code(e2), '400 INVALID_FIELD', `received_at ${v}`);
  }
  const ok = valid.SIM_SWAP(); ok.ts = '2028-02-29T00:00:00+06:00'; // leap day
  assert.equal(code(ok), 'OK');
});

test('extra unspecified fields are ignored, not rejected', () => {
  const e = valid.TRANSFER();
  e.something_new = { a: 1 }; e.customer.nickname = 'x'; e.counterparty.risk = 9;
  assert.equal(code(e), 'OK');
  const s = valid.SESSION_START(); s.config.extra = true;
  assert.equal(code(s), 'OK');
});

test('optional memo: absent, null, string are fine; first_seen key is required but may be null', () => {
  const absent = valid.TRANSFER();
  assert.equal(code(absent), 'OK');
  const nul = valid.TRANSFER(); nul.memo = null;
  assert.equal(code(nul), 'OK');
  const text = valid.TRANSFER(); text.memo = 'invest bonus';
  assert.equal(code(text), 'OK');
  const empty = valid.TRANSFER(); empty.memo = '';
  assert.equal(code(empty), 'OK');
  const cashNull = valid.MFS_CASHOUT(); cashNull.memo = null;
  assert.equal(code(cashNull), 'OK');

  const nullFirst = valid.TRANSFER(); // first_seen: null is valid (never paid before)
  assert.equal(nullFirst.counterparty.first_seen, null);
  assert.equal(code(nullFirst), 'OK');
  const dated = valid.TRANSFER(); dated.counterparty.first_seen = '2026-11-30';
  assert.equal(code(dated), 'OK');
  const missingKey = valid.TRANSFER(); delete missingKey.counterparty.first_seen;
  assert.equal(code(missingKey), '400 MISSING_FIELD');
});

test('avg_monthly_out may be 0', () => {
  const e = valid.TRANSFER(); e.customer.avg_monthly_out = 0;
  assert.equal(code(e), 'OK');
});

test('validateAccounts: UNKNOWN_ACCOUNT for money events and INTERNAL counterparties', () => {
  const known = new Set(['A-1', 'A-2']);
  const has = (id) => known.has(id);
  assert.equal(validateAccounts(valid.TRANSFER(), has).ok, true);
  const t = valid.TRANSFER(); t.account_id = 'A-9';
  assert.equal(validateAccounts(t, has).error, 'UNKNOWN_ACCOUNT');
  const internalBad = valid.TRANSFER(); internalBad.rail = 'INTERNAL'; // counterparty X-1 is not an A- account of the night
  assert.equal(validateAccounts(internalBad, has).error, 'UNKNOWN_ACCOUNT');
  const internalOk = valid.TRANSFER(); internalOk.rail = 'INTERNAL'; internalOk.counterparty.account_id = 'A-2';
  assert.equal(validateAccounts(internalOk, has).ok, true);
  const credit = valid.SALARY_CREDIT(); credit.account_id = 'A-9';
  assert.equal(validateAccounts(credit, has).error, 'UNKNOWN_ACCOUNT');
  assert.equal(validateAccounts(valid.LOGIN(), has).ok, true); // non-money events carry no account
});

test('validation does not mutate the event', () => {
  const e = valid.TRANSFER();
  const copy = JSON.stringify(e);
  validateEvent(e);
  assert.equal(JSON.stringify(e), copy);
});
