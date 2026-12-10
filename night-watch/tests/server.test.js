// Tests for server.js: HTTP behaviour, status codes, pass-through and crash safety.
// The processing layer (sessions/sequencing) is owned by other members, so these tests inject a small
// stand-in for it through createApp(deps). Validation and routing under test are the real code.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

const customer = {
  id: 'C-1', segment: 'SALARIED', age_band: '26-35', account_age_days: 100,
  last_active_days: 1, avg_monthly_out: 30000, home_geo: 'Dhaka',
};
const env = (type, seq) => ({
  session_id: 'S-1', seq, type, ts: '2026-12-10T23:20:00+06:00', received_at: '2026-12-10T23:20:03+06:00',
});
const start = () => ({
  ...env('SESSION_START', 1),
  config: {
    night_start: '2026-12-10T22:30:00+06:00', night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 5, gap_timeout_ms: 1500,
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 80000 }], rules: { version: 'R-1' },
  },
});
const transfer = (seq = 2) => ({
  ...env('TRANSFER', seq), customer, account_id: 'A-1', amount: 15000, rail: 'NPSB', device_id: 'D-1',
  geo: 'Dhaka', counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null },
});

// Stand-in processing layer that records what the server hands over.
const sessions = new Map();
const submitted = [];
let nextResult = null; // set by a test to force what submitEvent returns/throws
const deps = {
  getSession: (id) => sessions.get(id),
  createSession: (e) => { const s = { id: e.session_id, accounts: new Set(e.config.accounts.map((a) => a.account_id)) }; sessions.set(s.id, s); return s; },
  hasAccount: (s, id) => s.accounts.has(id),
  submitEvent: async (s, e) => {
    submitted.push(e);
    if (nextResult instanceof Error) throw nextResult;
    if (nextResult) return nextResult;
    return { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } };
  },
};

let server; let base;
before(async () => {
  server = createApp(deps).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

const post = (body, headers = { 'content-type': 'application/json' }) =>
  fetch(`${base}/decide`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const reset = () => { sessions.clear(); submitted.length = 0; nextResult = null; };

test('GET /health returns 200 {"status":"ok"}', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('malformed JSON -> 400 MALFORMED_JSON', async () => {
  reset();
  for (const body of ['{"session_id":', 'not json', '[1,2]', '"text"', '']) {
    const res = await post(body);
    assert.equal(res.status, 400, body);
    assert.deepEqual(await res.json(), { error: 'MALFORMED_JSON' });
  }
  assert.equal(submitted.length, 0);
});

test('malformed JSON is detected whatever the content type', async () => {
  const res = await post('{oops', { 'content-type': 'text/plain' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'MALFORMED_JSON' });
});

test('missing required field -> 400 MISSING_FIELD, nothing reaches processing', async () => {
  reset();
  const e = start(); delete e.config;
  const res = await post(e);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'MISSING_FIELD' });
  assert.equal(submitted.length, 0);
  assert.equal(sessions.size, 0); // an invalid SESSION_START creates no session
});

test('unknown event type -> 400 UNKNOWN_TYPE', async () => {
  reset();
  const res = await post({ ...env('NOPE', 2) });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'UNKNOWN_TYPE' });
});

test('invalid field type -> 400 INVALID_FIELD', async () => {
  reset();
  const res = await post({ ...transfer(), amount: '15000' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'INVALID_FIELD' });
});

test('unknown session -> 400 UNKNOWN_SESSION', async () => {
  reset();
  const res = await post(transfer());
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'UNKNOWN_SESSION' });
  assert.equal(submitted.length, 0);
});

test('unknown account -> 400 UNKNOWN_ACCOUNT', async () => {
  reset();
  await post(start());
  const res = await post({ ...transfer(), account_id: 'A-999' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'UNKNOWN_ACCOUNT' });
  const internal = { ...transfer(), rail: 'INTERNAL' }; // X-1 is not an account of the night
  assert.deepEqual(await (await post(internal)).json(), { error: 'UNKNOWN_ACCOUNT' });
});

test('valid events reach the processing layer and its answer is returned unchanged', async () => {
  reset();
  const res = await post(start());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].type, 'SESSION_START');

  const t = { ...transfer(), unknown_extra: 'ignored', memo: null };
  nextResult = { status: 200, body: { decision: 'HOLD', balance_after: 65000, facts: { a: null }, extra: [1] } };
  const res2 = await post(t);
  assert.equal(res2.status, 200);
  assert.deepEqual(await res2.json(), nextResult.body);
  assert.equal(submitted[1].amount, 15000);
});

test('409 and 422 from the processing layer pass through unchanged', async () => {
  reset();
  await post(start());
  for (const r of [
    { status: 409, body: { error: 'PAYLOAD_MISMATCH' } },
    { status: 409, body: { error: 'STALE_SEQ' } },
    { status: 422, body: { error: 'COMPILATION_FAILED' } },
  ]) {
    nextResult = r;
    const res = await post(transfer());
    assert.equal(res.status, r.status);
    assert.deepEqual(await res.json(), r.body);
  }
});

test('an exception in the processing layer gives 500 and the server keeps working', async () => {
  reset();
  await post(start());
  nextResult = new Error('boom');
  const res = await post(transfer());
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'INTERNAL_ERROR' });
  nextResult = null;
  const again = await fetch(`${base}/health`);
  assert.equal(again.status, 200);
  assert.equal((await post(transfer(3))).status, 200);
});

test('a processing layer that returns nothing usable gives 500', async () => {
  reset();
  await post(start());
  nextResult = { status: 'ok' };
  const res = await post(transfer());
  assert.equal(res.status, 500);
});

test('unknown routes return 404 JSON', async () => {
  const res = await fetch(`${base}/nope`);
  assert.equal(res.status, 404);
});
