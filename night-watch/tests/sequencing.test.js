// Comprehensive unit and integration tests for sequencing.js and session.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSession,
  getSession,
  removeSession,
  getAccount,
} from '../src/session.js';
import {
  submitEvent,
  hashEventPayload,
} from '../src/sequencing.js';
import { createApp } from '../src/server.js';
import { createProcessor } from '../src/processor.js';

function makeStartEvent(sessionId, { gapTimeoutMs = 150, balance = 50000 } = {}) {
  return {
    session_id: sessionId,
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:00+06:00',
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: gapTimeoutMs,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance }],
      rules: {
        version: 'R-TEST',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [],
      },
    },
  };
}

function makeEvent(sessionId, seq, type = 'SIM_SWAP', extra = {}) {
  const mm = String(30 + seq).padStart(2, '0');
  return {
    session_id: sessionId,
    seq,
    type,
    ts: `2026-12-10T22:${mm}:00+06:00`,
    received_at: `2026-12-10T22:${mm}:01+06:00`,
    customer: {
      id: 'C-1',
      segment: 'SALARIED',
      age_band: '26-35',
      account_age_days: 365,
      last_active_days: 1,
      avg_monthly_out: 10000,
      home_geo: 'Dhaka',
    },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. Sequencing unit tests
// ---------------------------------------------------------------------------

test('normal sequential processing advances nextSeq in order', async (t) => {
  const sid = 'SEQ-UNIT-1';
  const session = createSession(makeStartEvent(sid));
  t.after(() => removeSession(sid));

  const seen = [];
  const proc = async (_s, ev) => {
    seen.push(ev.seq);
    return { status: 200, body: { decision: 'ACK', seq: ev.seq } };
  };

  const r1 = await submitEvent(session, makeStartEvent(sid), proc);
  const r2 = await submitEvent(session, makeEvent(sid, 2), proc);
  const r3 = await submitEvent(session, makeEvent(sid, 3), proc);

  assert.equal(r1.status, 200);
  assert.equal(r2.body.seq, 2);
  assert.equal(r3.body.seq, 3);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(session.nextSeq, 4);
});

test('future sequence buffers and processes strictly after missing sequence arrives', async (t) => {
  const sid = 'SEQ-UNIT-2';
  const session = createSession(makeStartEvent(sid, { gapTimeoutMs: 500 }));
  t.after(() => removeSession(sid));

  const order = [];
  const proc = async (_s, ev) => {
    order.push(ev.seq);
    return { status: 200, body: { decision: 'ACK', seq: ev.seq } };
  };

  await submitEvent(session, makeStartEvent(sid, { gapTimeoutMs: 500 }), proc);

  // Send 4, then 3, then 5, then 2
  const p4 = submitEvent(session, makeEvent(sid, 4), proc);
  const p3 = submitEvent(session, makeEvent(sid, 3), proc);
  const p5 = submitEvent(session, makeEvent(sid, 5), proc);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, [1], 'buffered events must not process before seq 2');

  const p2 = submitEvent(session, makeEvent(sid, 2), proc);
  const results = await Promise.all([p2, p3, p4, p5]);

  assert.deepEqual(order, [1, 2, 3, 4, 5]);
  assert.deepEqual(
    results.map((r) => r.body.seq),
    [2, 3, 4, 5]
  );
  assert.equal(session.nextSeq, 6);
});

test('identical duplicates and received_at-only differences return original stored response', async (t) => {
  const sid = 'SEQ-UNIT-3';
  const session = createSession(makeStartEvent(sid));
  t.after(() => removeSession(sid));

  let version = 1;
  let calls = 0;
  const proc = async (_s, ev) => {
    calls += 1;
    return { status: 200, body: { decision: 'ACK', seq: ev.seq, version } };
  };

  await submitEvent(session, makeStartEvent(sid), proc);
  const ev2 = makeEvent(sid, 2);
  const first = await submitEvent(session, ev2, proc);

  // Mutate processor output to prove duplicate replays stored response, not re-execution
  version = 99;
  const dupExact = await submitEvent(session, ev2, proc);
  const dupDiffReceivedAt = await submitEvent(
    session,
    { ...ev2, received_at: '2026-12-10T23:59:59+06:00' },
    proc
  );

  assert.equal(calls, 2);
  assert.deepEqual(dupExact, first);
  assert.deepEqual(dupDiffReceivedAt, first);
  assert.equal(dupDiffReceivedAt.body.version, 1);
  assert.equal(
    hashEventPayload(ev2),
    hashEventPayload({ ...ev2, received_at: '2026-12-10T23:59:59+06:00' })
  );
});

test('conflicting duplicate payloads return 409 PAYLOAD_MISMATCH (stored and waiting)', async (t) => {
  const sid = 'SEQ-UNIT-4';
  const session = createSession(makeStartEvent(sid, { gapTimeoutMs: 500 }));
  t.after(() => removeSession(sid));

  const proc = async (_s, ev) => ({ status: 200, body: { decision: 'ACK', seq: ev.seq } });
  await submitEvent(session, makeStartEvent(sid, { gapTimeoutMs: 500 }), proc);

  const ev2 = makeEvent(sid, 2);
  await submitEvent(session, ev2, proc);

  // Stored mismatch
  const storedMismatch = await submitEvent(
    session,
    { ...ev2, type: 'LOGIN', device_id: 'D-1', geo: 'Dhaka', success: true },
    proc
  );
  assert.equal(storedMismatch.status, 409);
  assert.deepEqual(storedMismatch.body, { error: 'PAYLOAD_MISMATCH' });

  // Waiting duplicate (same payload) vs waiting mismatch (different payload) while seq 3 is missing
  const ev4a = makeEvent(sid, 4);
  const ev4b = { ...ev4a, received_at: '2026-12-10T23:50:00+06:00' };
  const ev4bad = { ...ev4a, ts: '2026-12-10T22:45:00+06:00' };

  const p4a = submitEvent(session, ev4a, proc);
  const p4b = submitEvent(session, ev4b, proc);
  const waitingMismatch = await submitEvent(session, ev4bad, proc);

  assert.equal(waitingMismatch.status, 409);
  assert.deepEqual(waitingMismatch.body, { error: 'PAYLOAD_MISMATCH' });

  await submitEvent(session, makeEvent(sid, 3), proc);
  const [r4a, r4b] = await Promise.all([p4a, p4b]);
  assert.deepEqual(r4a, r4b);
  assert.equal(r4a.status, 200);
});

test('gap timeout skips missing sequences and late arrival returns 409 STALE_SEQ', async (t) => {
  const sid = 'SEQ-UNIT-5';
  const session = createSession(makeStartEvent(sid, { gapTimeoutMs: 60 }));
  t.after(() => removeSession(sid));

  const processed = [];
  const proc = async (_s, ev) => {
    processed.push(ev.seq);
    return { status: 200, body: { decision: 'ACK', seq: ev.seq } };
  };

  await submitEvent(session, makeStartEvent(sid, { gapTimeoutMs: 60 }), proc);

  // Skip seq 2 and 3; send seq 4 and 5
  const [r4, r5] = await Promise.all([
    submitEvent(session, makeEvent(sid, 4), proc),
    submitEvent(session, makeEvent(sid, 5), proc),
  ]);

  assert.equal(r4.status, 200);
  assert.equal(r5.status, 200);
  assert.deepEqual(processed, [1, 4, 5]);
  assert.equal(session.skipped.has(2), true);
  assert.equal(session.skipped.has(3), true);
  assert.equal(session.nextSeq, 6);

  const late2 = await submitEvent(session, makeEvent(sid, 2), proc);
  const late3 = await submitEvent(session, makeEvent(sid, 3), proc);
  assert.equal(late2.status, 409);
  assert.deepEqual(late2.body, { error: 'STALE_SEQ' });
  assert.equal(late3.status, 409);
  assert.deepEqual(late3.body, { error: 'STALE_SEQ' });
  assert.deepEqual(processed, [1, 4, 5]);
});

test('concurrent out-of-order burst of 25 events processes strictly in sequence order', async (t) => {
  const sid = 'SEQ-UNIT-6';
  const session = createSession(makeStartEvent(sid, { gapTimeoutMs: 500 }));
  t.after(() => removeSession(sid));

  const processed = [];
  const proc = async (_s, ev) => {
    await new Promise((r) => setTimeout(r, 2));
    processed.push(ev.seq);
    return { status: 200, body: { decision: 'ACK', seq: ev.seq } };
  };

  const pending = [];
  for (let seq = 25; seq >= 1; seq -= 1) {
    const ev = seq === 1 ? makeStartEvent(sid, { gapTimeoutMs: 500 }) : makeEvent(sid, seq);
    pending.push(submitEvent(session, ev, proc));
  }

  const results = await Promise.all(pending);
  assert.equal(results.length, 25);
  assert.deepEqual(
    processed,
    Array.from({ length: 25 }, (_, i) => i + 1)
  );
  assert.equal(session.nextSeq, 26);
});

// ---------------------------------------------------------------------------
// 2. Session + Sequencing + Pipeline HTTP integration tests
// ---------------------------------------------------------------------------

test('HTTP integration: independent sessions, invalid non-consumption, duplicates, and financial isolation', async (t) => {
  const sidA = 'SEQ-INT-A';
  const sidB = 'SEQ-INT-B';
  const processor = createProcessor({ compileOptions: { useCache: false } });
  const app = createApp({
    submitEvent: (s, e) => submitEvent(s, e, processor),
  });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((r) => server.close(r));
    removeSession(sidA);
    removeSession(sidB);
  });

  const post = async (body) => {
    const res = await fetch(`${base}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  // Start two independent sessions
  const startA = await post(makeStartEvent(sidA, { gapTimeoutMs: 500, balance: 20000 }));
  const startB = await post(makeStartEvent(sidB, { gapTimeoutMs: 500, balance: 50000 }));
  assert.equal(startA.status, 200);
  assert.equal(startB.status, 200);

  // Duplicate SESSION_START identical vs conflicting
  const dupStartA = await post(makeStartEvent(sidA, { gapTimeoutMs: 500, balance: 20000 }));
  assert.equal(dupStartA.status, 200);
  const badStartA = await post(makeStartEvent(sidA, { gapTimeoutMs: 999, balance: 20000 }));
  assert.equal(badStartA.status, 409);
  assert.deepEqual(badStartA.body, { error: 'PAYLOAD_MISMATCH' });

  // Invalid events at seq 2 on sidA must return 400 and NOT consume seq 2 or change balance
  const invalidAmount = await post(
    makeEvent(sidA, 2, 'BILL_PAY', { account_id: 'A-1', amount: -50, biller_category: 'GAS' })
  );
  assert.equal(invalidAmount.status, 400);
  assert.deepEqual(invalidAmount.body, { error: 'INVALID_FIELD' });

  const unknownAccount = await post(
    makeEvent(sidA, 2, 'BILL_PAY', { account_id: 'A-999', amount: 1000, biller_category: 'GAS' })
  );
  assert.equal(unknownAccount.status, 400);
  assert.deepEqual(unknownAccount.body, { error: 'UNKNOWN_ACCOUNT' });
  assert.equal(getAccount(getSession(sidA), 'A-1').available, 20000);

  // Put sidA seq 3 in waiting room (missing seq 2), then verify sidB processes seq 2 independently
  const pA3 = post(
    makeEvent(sidA, 3, 'BILL_PAY', { account_id: 'A-1', amount: 3000, biller_category: 'GAS' })
  );
  const rB2 = await post(
    makeEvent(sidB, 2, 'BILL_PAY', { account_id: 'A-1', amount: 5000, biller_category: 'GAS' })
  );
  assert.equal(rB2.status, 200);
  assert.equal(rB2.body.balance_after, 45000);

  // Complete sidA seq 2 and let sidA seq 3 drain
  const validA2 = makeEvent(sidA, 2, 'BILL_PAY', {
    account_id: 'A-1',
    amount: 4000,
    biller_category: 'GAS',
  });
  const rA2 = await post(validA2);
  const rA3 = await pA3;
  assert.equal(rA2.status, 200);
  assert.equal(rA2.body.balance_after, 16000);
  assert.equal(rA3.status, 200);
  assert.equal(rA3.body.balance_after, 13000);

  // Duplicate sidA seq 2 must NOT debit again
  const dupA2 = await post({ ...validA2, received_at: '2026-12-10T23:45:00+06:00' });
  assert.equal(dupA2.status, 200);
  assert.equal(dupA2.body.balance_after, 16000);
  assert.equal(getAccount(getSession(sidA), 'A-1').available, 13000);
  assert.equal(getAccount(getSession(sidB), 'A-1').available, 45000);

  // SESSION_END on both
  const endA = await post(makeEvent(sidA, 4, 'SESSION_END'));
  const endB = await post(makeEvent(sidB, 3, 'SESSION_END'));
  assert.deepEqual(endA.body, {
    decision: 'ACK',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
  });
  assert.deepEqual(endB.body, {
    decision: 'ACK',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
  });
});
