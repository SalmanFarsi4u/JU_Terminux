// End-to-end test of the REAL modules over HTTP (server -> validate -> session -> sequencing -> processor
// -> compiler -> pipeline -> engine -> features), replaying the official Night 0 file.
// Only the LLM is replaced: llmClient returns the compiled rules printed in Rule Language section 1.7
// for the two rules of P-03, so no API key or network is needed. Everything else is production code.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/server.js';
import { createProcessor } from '../src/processor.js';
import * as sequencing from '../src/sequencing.js';
import * as session from '../src/session.js';

const night = JSON.parse(readFileSync(new URL('../data/Night_Watch_Night_0.json', import.meta.url), 'utf8'));

// Compiled forms from Rule Language section 1.7 (the official answer key for these two texts).
const R_ATO_02 = {
  id: 'R-ATO-02',
  when: { all: [
    { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    { fact: 'counterparty.is_new', op: 'eq', value: true },
    { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] },
  ] },
  then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
  stop: true,
};
const R_ATO_03 = {
  id: 'R-ATO-03',
  when: { all: [
    { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
    { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
  ] },
  then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
  stop: false,
};
const llmClient = async () => [R_ATO_02, R_ATO_03];

let server; let base;
before(async () => {
  const processor = createProcessor({ compileOptions: { llmClient, useCache: false } });
  const app = createApp({ submitEvent: (s, e) => sequencing.submitEvent(s, e, processor) });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => { server.close(r); session.removeSession('S-014'); }));

const post = async (event) => {
  const res = await fetch(`${base}/decide`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event),
  });
  return { status: res.status, body: await res.json() };
};
const delivery = (seq) => night.deliveries.find((d) => d.event.seq === seq);

function assertMatches(seq, actual) {
  const d = delivery(seq);
  assert.equal(actual.status, d.status, `seq ${seq} status`);
  for (const key of ['decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after']) {
    if (key in d.body) assert.deepEqual(actual.body[key], d.body[key], `seq ${seq} ${key}`);
  }
  for (const [k, v] of Object.entries(d.body.facts ?? {})) {
    assert.deepEqual(actual.body.facts?.[k], v, `seq ${seq} fact ${k}`);
  }
}

test('Night 0 replays with every expected response, including the out-of-order wave [4,3]', async () => {
  assertMatches(1, await post(delivery(1).event));
  assertMatches(2, await post(delivery(2).event));
  // wave "ooo", order [4, 3]: seq 4 arrives first and must wait for seq 3
  const p4 = post(delivery(4).event);
  await new Promise((r) => setTimeout(r, 50));
  const p3 = post(delivery(3).event);
  assertMatches(4, await p4);
  assertMatches(3, await p3);
  assertMatches(5, await post(delivery(5).event));
  assertMatches(6, await post(delivery(6).event));
  assertMatches(7, await post(delivery(7).event));
});

test('a duplicate returns the first response; a changed payload gives 409 PAYLOAD_MISMATCH', async () => {
  const again = await post(delivery(6).event);
  assertMatches(6, again);
  const changed = await post({ ...delivery(6).event, amount: 1 });
  assert.equal(changed.status, 409);
  assert.deepEqual(changed.body, { error: 'PAYLOAD_MISMATCH' });
});

test('a money event for an unknown account is 400 UNKNOWN_ACCOUNT through the real session module', async () => {
  const e = { ...delivery(6).event, seq: 99, account_id: 'A-NOPE' };
  const res = await post(e);
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'UNKNOWN_ACCOUNT' });
});
