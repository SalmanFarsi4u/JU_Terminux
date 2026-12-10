// Compiler / grammar-validation / error-path tests. ALL TESTS IN THIS FILE ARE MOCKED OR OFFLINE:
// the LLM is replaced by `llmClient` or by an injected fetch. They prove validation and failure handling,
// NOT that natural language is understood (that is tests/compiler.live.test.js, which calls the real APIs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCompiledRule } from '../src/compiler/checks.js';
import { extractOutcome } from '../src/compiler/outcome.js';
import { compileRuleset, clearCompilerCache } from '../src/compiler/index.js';
import { callGemini, callGroq } from '../src/compiler/llm.js';

const TEXT = 'Hold it for the analysts as an account takeover and keep checking the rest when the amount is at least 5 Taka.';
const src = { id: 'R', priority: 1, enabled: true, text: TEXT };
const good = () => ({ id: 'R', when: { fact: 'event.amount', op: 'gte', value: 5 }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false });
const problems = (rule, source = src) => checkCompiledRule(source, rule);
const withThen = (then) => ({ ...good(), then });

test('grammar: a correct rule has no problems', () => assert.deepEqual(problems(good()), []));

test('grammar: invalid decisions, reasons, freeze and stop are rejected', () => {
  assert.ok(problems(withThen({ decision: 'BLOCK', reason: 'ACCOUNT_TAKEOVER' })).length > 0);
  assert.ok(problems(withThen({ decision: 'HOLD', reason: 'FRAUD' })).length > 0);
  assert.ok(problems(withThen({ decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: true })).some((p) => /freeze/.test(p)), 'freeze only on DECLINE');
  assert.ok(problems(withThen({ decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: 'yes' })).length > 0);
  assert.ok(problems({ ...good(), stop: 'no' }).length > 0);
  assert.ok(problems({ ...good(), then: undefined }).length > 0);
});

test('grammar: unsupported operators, missing fields and wrong value types are rejected', () => {
  const leaf = (l) => problems({ ...good(), when: l });
  assert.ok(leaf({ fact: 'event.amount', op: 'between', value: [1, 2] }).length > 0);
  assert.ok(leaf({ fact: 'event.amount', op: 'gt' }).length > 0, 'missing value');
  assert.ok(leaf({ fact: 'event.amount', op: 'gt', value: '5' }).length > 0, 'gt needs an integer');
  assert.ok(leaf({ fact: 'event.amount', op: 'gt', value: true }).length > 0, 'booleans are not numbers');
  assert.ok(leaf({ fact: 'event.amount', op: 'gt', value: 5.5 }).length > 0);
  assert.ok(leaf({ fact: 'event.memo', op: 'contains_any', value: 'police' }).length > 0, 'contains_any needs an array');
  assert.ok(leaf({ fact: 'event.memo', op: 'contains_any', value: [1] }).length > 0, 'contains_any needs strings');
  assert.ok(leaf({ fact: 'event.rail', op: 'in', value: 'RTGS' }).length > 0, 'in needs an array');
  assert.ok(leaf({ op: 'gt', value: 1 }).length > 0, 'missing fact');
  assert.ok(leaf({ fact: 'f.not_a_feature', op: 'gt', value: 1 }).length > 0, 'fact not in the table');
  assert.ok(leaf({ fact: 'f.out_count_7m', op: 'gt', value: 1 }).length > 0, 'window not defined by the table');
  assert.ok(leaf({ fact: 'event.amount', op: 'gt', value: 1, extra: 1 }).length > 0, 'unexpected key');
  assert.deepEqual(leaf({ fact: 'event.amount', op: 'gt', value: 5_000_000_000 }), [], '>32-bit integers are allowed');
  assert.deepEqual(leaf({ fact: 'unknown.risk_score', op: 'gte', value: 80 }), [], 'out-of-table concept => unknown.* placeholder (reads as missing)');
  assert.deepEqual(leaf({ fact: 'event.memo', op: 'is_missing' }), []);
});

test('grammar: invalid nested conditions and depth > 5 are rejected', () => {
  const leaf = { fact: 'event.amount', op: 'gt', value: 1 };
  assert.ok(problems({ ...good(), when: { all: 'x' } }).length > 0);
  assert.ok(problems({ ...good(), when: { all: [leaf], any: [leaf] } }).length > 0, 'sibling keys');
  assert.ok(problems({ ...good(), when: { all: [{ nothing: true }] } }).length > 0);
  assert.ok(problems({ ...good(), when: { not: [leaf] } }).length > 0, 'not takes a single condition');
  assert.deepEqual(problems({ ...good(), when: { all: [] } }), [], 'empty all is allowed (always true)');
  assert.deepEqual(problems({ ...good(), when: { any: [] } }), [], 'empty any is allowed (never true)');
  let deep = leaf; for (let i = 0; i < 4; i += 1) deep = { all: [deep] }; // depth 5
  assert.deepEqual(problems({ ...good(), when: deep }), []);
  deep = { all: [deep] }; // depth 6
  assert.ok(problems({ ...good(), when: deep }).some((p) => /depth/.test(p)));
});

test('grammar: the compiled outcome must agree with the words of the rule text', () => {
  assert.ok(problems(withThen({ decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false })).some((p) => /decision/.test(p)));
  assert.ok(problems(withThen({ decision: 'HOLD', reason: 'MULE_ACTIVITY' })).some((p) => /reason/.test(p)));
  assert.ok(problems({ ...good(), stop: true }).some((p) => /stop/.test(p)));
  assert.ok(problems({ ...good(), when: { fact: 'event.memo', op: 'eq', value: 'x' } }, { ...src, text: TEXT.replace('the amount is at least 5 Taka', 'the memo is equal to "cash"') }).some((p) => /cash/.test(p)), 'quoted literal must appear in the compiled values');
});

test('outcome extraction on the three official rule texts', () => {
  assert.deepEqual(extractOutcome("If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."),
    { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true, stop: true });
  assert.deepEqual(extractOutcome("If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."),
    { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false, stop: false });
});

// ---- compileRuleset with a mocked LLM ---------------------------------------------------------
const ruleset = (rules = [src]) => ({ version: 'V', default: { decision: 'APPROVE', reason: 'NONE' }, rules });
const run = (llmClient, rs = ruleset(), extra = {}) => { clearCompilerCache(); return compileRuleset(rs, { llmClient, useCache: false, ...extra }); };

test('MOCK: valid output compiles; disabled rules are dropped; rules sorted by priority then id; factNames collected', async () => {
  const mk = (id, p, enabled, fact) => ({ id, priority: p, enabled, text: TEXT });
  const rs = ruleset([mk('B', 20, true), mk('A', 20, true), mk('Z', 5, true), mk('D', 1, false)]);
  const llm = async () => ['A', 'B', 'Z'].map((id) => ({ ...good(), id, when: { fact: 'f.out_count_10m', op: 'gte', value: 5 } }));
  const r = await run(llm, rs);
  assert.equal(r.ok, true); assert.equal(r.status, 200);
  assert.deepEqual(r.body, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
  assert.deepEqual(r.ruleset.rules.map((x) => x.id), ['Z', 'A', 'B']);
  assert.ok(r.ruleset.rules.every((x) => x.enabled === true));
  assert.deepEqual([...r.ruleset.factNames], ['f.out_count_10m']);
});

test('MOCK: malformed LLM output, a missing rule, or invalid rules give 422 COMPILATION_FAILED (never a silent ACK)', async () => {
  for (const [label, llm] of [
    ['not an array', async () => ({ foo: 1 })],
    ['string', async () => 'oops'],
    ['empty array', async () => []],
    ['wrong id', async () => [{ ...good(), id: 'OTHER' }]],
    ['invalid decision', async () => [{ ...good(), then: { decision: 'BLOCK', reason: 'NONE' } }]],
    ['unknown fact', async () => [{ ...good(), when: { fact: 'f.bogus', op: 'gt', value: 1 } }]],
    ['wrong outcome vs text', async () => [{ ...good(), then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false } }]],
    ['provider throws', async () => { throw new Error('boom'); }],
  ]) {
    const r = await run(llm);
    assert.equal(r.ok, false, label); assert.equal(r.status, 422, label);
    assert.deepEqual(r.body, { error: 'COMPILATION_FAILED' }, label);
  }
});

test('MOCK: a first bad answer is retried with the error list and can still succeed', async () => {
  let calls = 0; const prompts = [];
  const llm = async (prompt) => { calls += 1; prompts.push(prompt); return calls === 1 ? [{ ...good(), then: { decision: 'BLOCK', reason: 'NONE' } }] : [good()]; };
  const r = await run(llm);
  assert.equal(calls, 2); assert.equal(r.ok, true);
  assert.ok(/BLOCK|decision/i.test(prompts[1]), 'second prompt carries the previous errors');
});

test('MOCK: an invalid ruleset structure is rejected', async () => {
  for (const bad of [null, {}, { default: { decision: 'APPROVE', reason: 'NONE' } }, { rules: [] }]) {
    const r = await run(async () => [], bad);
    assert.equal(r.status, 422);
  }
});

test('MOCK: a failed compilation keeps the previous ruleset (RULES_UPDATE) or an empty ruleset with the default (SESSION_START)', async () => {
  const previous = { version: 'OLD', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'KEEP' }], factNames: new Set() };
  const r = await run(async () => { throw new Error('x'); }, ruleset(), { previousRuleset: previous });
  assert.equal(r.ruleset, previous);
  const r2 = await run(async () => { throw new Error('x'); }, { ...ruleset(), default: { decision: 'HOLD', reason: 'NONE' } });
  assert.deepEqual([r2.ruleset.rules, r2.ruleset.default.decision], [[], 'HOLD']);
});

test('REAL FUNCTION, NO NETWORK: missing API keys give 422 with an explanatory error list', async () => {
  const saved = { g: process.env.GEMINI_API_KEY, q: process.env.GROQ_API_KEY };
  delete process.env.GEMINI_API_KEY; delete process.env.GROQ_API_KEY;
  try {
    clearCompilerCache();
    const r = await compileRuleset(ruleset(), { useCache: false });
    assert.equal(r.status, 422); assert.deepEqual(r.body, { error: 'COMPILATION_FAILED' });
    assert.ok(/No LLM provider configured/.test(r.errors.join()));
    assert.equal((await compileRuleset(ruleset([]), { useCache: false })).status, 200, 'a ruleset without enabled rules needs no LLM');
  } finally {
    if (saved.g) process.env.GEMINI_API_KEY = saved.g; if (saved.q) process.env.GROQ_API_KEY = saved.q;
  }
});

// ---- provider clients with an injected fetch (no network) -------------------------------------
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

test('MOCK FETCH: provider HTTP errors, timeouts and invalid JSON reject (not swallowed)', async () => {
  await assert.rejects(callGemini('p', { apiKey: 'k', fetchFn: async () => jsonRes(503, { error: 'busy' }) }), /HTTP 503/);
  await assert.rejects(callGroq('p', { apiKey: 'k', fetchFn: async () => jsonRes(429, { error: 'rate' }) }), /HTTP 429/);
  await assert.rejects(callGemini('p', { apiKey: 'k', timeoutMs: 30, fetchFn: (u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))) }), /timed out/);
  await assert.rejects(callGemini('p', { apiKey: 'k', fetchFn: async () => jsonRes(200, { candidates: [{ content: { parts: [{ text: '{not json' }] } }] }) }), /invalid JSON/);
  await assert.rejects(callGroq('p', { apiKey: 'k', fetchFn: async () => jsonRes(200, { choices: [{ message: { content: '' } }] }) }), /empty/);
  await assert.rejects(callGemini('p', { apiKey: '', fetchFn: async () => jsonRes(200, {}) }), /not configured/);
  const ok = await callGemini('p', { apiKey: 'k', fetchFn: async () => jsonRes(200, { candidates: [{ content: { parts: [{ text: '```json\n[{"a":1}]\n```' }] } }] }) });
  assert.deepEqual(ok, [{ a: 1 }], 'code fences are stripped');
});
