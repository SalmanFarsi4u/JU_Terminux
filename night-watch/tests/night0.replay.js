// Replays data/Night_Watch_Night_0.json against the running server and diffs responses.
// Run with: npm run replay (start the server first).
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NIGHT0_PATH = resolve(__dirname, '../data/Night_Watch_Night_0.json');
const BASE_URL = (process.env.NIGHT_WATCH_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '');

const MONEY_EVENT_TYPES = new Set([
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
  'SALARY_CREDIT',
  'REMITTANCE_IN'
]);

async function postDecide(event) {
  const res = await fetch(`${BASE_URL}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event)
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    throw new Error(`seq ${event.seq} returned non-JSON body (HTTP ${res.status}): ${text}`);
  }
  return { status: res.status, body };
}

function compareDelivery(delivery, actual) {
  const expected = delivery.body;
  const seq = delivery.event.seq;

  assert.equal(actual.status, delivery.status, `seq ${seq}: HTTP status mismatch`);
  assert.equal(actual.body.decision, expected.decision, `seq ${seq}: decision mismatch`);
  assert.deepEqual(actual.body.reason_codes, expected.reason_codes, `seq ${seq}: reason_codes mismatch`);
  assert.deepEqual(actual.body.matched_rules, expected.matched_rules, `seq ${seq}: matched_rules mismatch`);
  assert.deepEqual(actual.body.actions, expected.actions, `seq ${seq}: actions mismatch`);

  if (Object.prototype.hasOwnProperty.call(expected, 'balance_after')) {
    assert.equal(actual.body.balance_after, expected.balance_after, `seq ${seq}: balance_after mismatch`);
  }

  if (Object.prototype.hasOwnProperty.call(expected, 'facts')) {
    assert.ok(actual.body.facts && typeof actual.body.facts === 'object', `seq ${seq}: missing facts object`);
    for (const [factKey, expectedVal] of Object.entries(expected.facts)) {
      assert.deepEqual(actual.body.facts[factKey], expectedVal, `seq ${seq}: fact ${factKey} mismatch`);
    }
    for (const actualKey of Object.keys(actual.body.facts)) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(expected.facts, actualKey),
        `seq ${seq}: unexpected extra fact "${actualKey}"`
      );
    }
  }

  if (MONEY_EVENT_TYPES.has(delivery.event.type)) {
    assert.equal(typeof actual.body.explanation, 'string', `seq ${seq}: explanation must be a string`);
    assert.ok(actual.body.explanation.trim().length > 0, `seq ${seq}: explanation must not be empty`);
  }
}

async function main() {
  const raw = await readFile(NIGHT0_PATH, 'utf8');
  const night0 = JSON.parse(raw);

  // Check /health first
  const healthRes = await fetch(`${BASE_URL}/health`);
  const healthJson = await healthRes.json();
  assert.equal(healthRes.status, 200, '/health status must be 200');
  assert.deepEqual(healthJson, { status: 'ok' }, '/health body must be {"status":"ok"}');

  const deliveries = night0.deliveries;
  const waves = night0.waves || [];
  let passed = 0;
  let i = 0;

  while (i < deliveries.length) {
    const current = deliveries[i];

    if (current.wave === 'ooo' && Number.isInteger(current.block)) {
      const blockId = current.block;
      const blockDeliveries = [];
      while (i < deliveries.length && deliveries[i].wave === 'ooo' && deliveries[i].block === blockId) {
        blockDeliveries.push(deliveries[i]);
        i += 1;
      }

      const bySeq = new Map(blockDeliveries.map((d) => [d.event.seq, d]));
      const sendOrder = waves[blockId]?.order || blockDeliveries.map((d) => d.event.seq);

      const pending = [];
      for (let k = 0; k < sendOrder.length; k += 1) {
        const delivery = bySeq.get(sendOrder[k]);
        assert.ok(delivery, `Missing delivery for seq ${sendOrder[k]} in ooo block ${blockId}`);
        if (k > 0) {
          await new Promise((r) => setTimeout(r, 25));
        }
        pending.push(
          postDecide(delivery.event).then((actual) => ({ delivery, actual }))
        );
      }

      const results = await Promise.all(pending);
      for (const { delivery, actual } of results) {
        compareDelivery(delivery, actual);
        console.log(`PASS seq ${delivery.event.seq} (${delivery.event.type}, ooo block ${blockId})`);
        passed += 1;
      }
    } else {
      const actual = await postDecide(current.event);
      compareDelivery(current, actual);
      console.log(`PASS seq ${current.event.seq} (${current.event.type})`);
      passed += 1;
      i += 1;
    }
  }

  console.log(`Night 0 (${night0.night}) replay passed: ${passed}/${deliveries.length} deliveries matched.`);
}

main().catch((err) => {
  console.error('Night 0 replay failed:', err.message);
  process.exitCode = 1;
});
