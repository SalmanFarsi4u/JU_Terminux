# NIGHT WATCH: Handoff for the coding agent (Antigravity)

Project: RUET CSE Fest 2K27, Byte City AI Hackathon, Mission 01 "Night Watch".
Stack: JavaScript, Node.js (>=20), Express, GitHub, Render.
Deadline: submissions lock at **10:00 PM, 10 Dec 2026 (UTC+6)**. Roughly 4 hours of build time.

---

## 0. HOW TO USE THIS FILE

1. Put the three official files in `/docs`: `Night_Watch_Problem_Statement.pdf`, `Night_Watch_Rule_Language.pdf`, `Night_Watch_Night_0.json` (copy the JSON also to `/data`). **They are the source of truth.** If this file disagrees with them, they win. Tell the user.
2. Work through **Section 12 (phases) in order**. Do not skip ahead. Each phase has an acceptance test.
3. Obey **Section 1 (hard rules)** at all times.
4. Items marked **[OPEN]** are not defined by the documents. Use the stated default, isolate it in ONE function, and list it in the final report to the user.
5. Ask the user before: adding dependencies, committing secrets, or changing the architecture.

---

## 1. HARD RULES (never violate)

1. **Every decision is deterministic JavaScript.** An LLM may be used ONLY to translate rule English into JSON (Section 9). Never to decide a transaction.
2. **Only one runtime dependency: `express`.** Use built-in `fetch`, `node:test`, `node:crypto`. No database, no frontend, no queues, no microservices.
3. **All state is in memory, in a per-session object.** No module-level mutable state shared between sessions.
4. **No `await` between reading and changing a balance.** Money logic must run synchronously inside one event step. This is the entire concurrency story.
5. **Never use `received_at`** for ordering, features, or decisions. Exclude it when hashing payloads for duplicate detection.
6. **Never return 422.** The spec says it is never the expected answer. Compile best-effort and answer ACK (Section 9.6).
7. **Do not add fraud checks of your own.** Enforce rule text exactly, even if it looks wrong.
8. **No API keys in the repo.** Use environment variables: `GEMINI_API_KEY`, `GROQ_API_KEY`. Keep `.env` in `.gitignore`.
9. **Every request must be answered in under 8 s.** Add a hard safety net at about 7 s.
10. Be strict about types in the rule engine: booleans are not numbers, and JS coercion must never decide a comparison.

---

## 2. API CONTRACT

| Method | Path | Behaviour |
|---|---|---|
| GET | `/health` | 200 `{"status":"ok"}` |
| POST | `/decide` | One event JSON in, one response JSON out, synchronously |

- Parse the body yourself (`express.text({type:'*/*', limit:'1mb'})` then `JSON.parse`) so every parse failure becomes `400 {"error":"MALFORMED_JSON"}`. A non-object body (array, string, number, null) is also `MALFORMED_JSON`.
- Bind to `process.env.PORT` on `0.0.0.0`. Add `process.on('uncaughtException'/'unhandledRejection')` logging so one bad event cannot kill the process.
- Any other HTTP status or non-JSON body fails every check on that event.

---

## 3. EVENT TYPES AND REQUIRED FIELDS (15 types)

Envelope on every event: `session_id` (string), `seq` (integer), `type`, `ts`, `received_at`.
Timestamp format is exactly `YYYY-MM-DDTHH:MM:SS+06:00` (whole seconds). Anything else is `INVALID_FIELD`. `ts` strictly increases with `seq`. Unknown extra fields are ignored.

| Type | Extra required fields |
|---|---|
| `SESSION_START` | `config`: `night_start`, `night_end`, `hold_capacity_per_hour` (int), `gap_timeout_ms` (int), `accounts[]` of `{account_id, customer_id, balance}`, `rules` (ruleset) |
| `SESSION_END` | none |
| `RULES_UPDATE` | `rules`: complete new ruleset `{version, default:{decision,reason}, rules:[{id, priority, enabled, text}]}` |
| `TRANSFER` (money out) | `customer`, `account_id`, `amount`, `rail` (NPSB/BEFTN/RTGS/INTERNAL), `device_id`, `geo`, `counterparty{account_id, bank, name, first_seen}` (the `first_seen` KEY is required, value may be null), `memo` (optional, may be null) |
| `MFS_CASHOUT` (money out) | `customer`, `account_id`, `amount`, `agent_id`, `geo`, `memo` (optional) |
| `CARD_TXN` (money out) | `customer`, `account_id`, `amount`, `card_id`, `merchant{id, category, country}`, `entry_mode` (ONLINE/POS) |
| `BILL_PAY` (money out) | `customer`, `account_id`, `amount`, `biller_category` |
| `SALARY_CREDIT` (money in) | `customer`, `account_id`, `amount`, `source` |
| `REMITTANCE_IN` (money in) | `customer`, `account_id`, `amount`, `source_country` |
| `LOGIN` | `customer`, `device_id`, `geo`, `success` (boolean) |
| `DEVICE_CHANGE` | `customer`, `old_device_id`, `new_device_id` |
| `SIM_SWAP` | `customer` |
| `PASSWORD_RESET` | `customer`, `device_id`, `method` (open string) |
| `BENEFICIARY_ADD` | `customer`, `beneficiary{account_id, bank, name}` |
| `ANALYST_VERDICT` | `ref_seq` (int), `verdict` (FRAUD/LEGIT) |

Customer block (all required wherever `customer` appears): `id`, `segment` (STUDENT/SALARIED/BUSINESS/ELDERLY/EXPAT_FAMILY/GENERAL), `age_band` (18-25/26-35/36-45/46-59/60+), `account_age_days`, `last_active_days`, `avg_monthly_out` (can be 0), `home_geo`. The profile never changes within a night. Each customer owns exactly one account.

`amount` must be a positive integer (not float, not string, not <= 0). `account_id` must be in `config.accounts`. For `rail: INTERNAL`, `counterparty.account_id` must also be in `config.accounts`.

---

## 4. ERROR RESPONSES

Body is always `{"error":"<CODE>"}`. Status and code are both graded.

| Status | Code | When |
|---|---|---|
| 400 | `MALFORMED_JSON` | Body is not valid JSON or not an object |
| 400 | `MISSING_FIELD` | Required field absent, or present as null (except `first_seen` and `memo`) |
| 400 | `INVALID_FIELD` | Wrong type or impossible value (non-integer or non-positive amount, unknown rail, bad timestamp, etc.) |
| 400 | `UNKNOWN_TYPE` | `type` is not one of the 15 |
| 400 | `UNKNOWN_SESSION` | `session_id` never had a SESSION_START |
| 400 | `UNKNOWN_ACCOUNT` | Money event `account_id`, or INTERNAL `counterparty.account_id`, not in `config.accounts` |
| 409 | `PAYLOAD_MISMATCH` | Seq already held, but payload differs |
| 409 | `STALE_SEQ` | Night already moved past this seq without it |

- Each invalid test event has exactly one problem.
- A 400 changes no state, is **not stored**, and does **not use up its seq**. Validate BEFORE buffering.
- Suggested validation order: parse, envelope (`session_id`, `seq`, `type`, `ts`), type known, type fields, session exists, account exists, then duplicate/stale/mismatch.

---

## 5. RESPONSE FORMATS

Money events (HTTP 200):
```json
{
  "decision": "APPROVE|HOLD|DECLINE",
  "reason_codes": ["..."],
  "matched_rules": ["..."],
  "actions": [] ,
  "balance_after": 65000,
  "facts": { "f.some_fact": 1 },
  "explanation": "human readable string (not scored, but required)"
}
```
- `actions` is `[]` or `[{"type":"FREEZE","account_id":"A-..."}]`.
- Every money event, including declines and money-in, includes `balance_after` (available balance after the event) and `explanation`.
- `facts` is required only if the event reached the rule engine (pipeline step 4). Otherwise omit it or send `{}`.

**Every non-money event** (including SESSION_START, RULES_UPDATE, SESSION_END, ANALYST_VERDICT) returns exactly:
```json
{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}
```

Reason codes: rule reasons are `ACCOUNT_TAKEOVER`, `MULE_ACTIVITY`, `SOCIAL_ENGINEERING_SCAM`, `CARD_TESTING`, `DORMANT_REACTIVATION`, `NONE`. System codes (pipeline only): `ACCOUNT_FROZEN`, `INSUFFICIENT_FUNDS`, `HOLD_CAPACITY_EXCEEDED`.

**facts rules:** include the value of every built-in fact and `f.*` feature read by any **enabled** rule of the live ruleset, computed for this event, `null` if missing. Include facts of rules that did not match and of rules skipped by an earlier `stop`. Do NOT include `event.*` fields, disabled rules' facts, or features no rule reads.

---

## 6. BANK MECHANICS

**Money in** (`SALARY_CREDIT`, `REMITTANCE_IN`): always credited, even to a frozen account. Respond APPROVE, `["NONE"]`, `matched_rules: []`, `actions: []`. No rules, no facts.
**Money out** (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`) go through this pipeline. The first step that responds ends it, except steps 5 to 7 always follow step 4:

1. (money in handled above)
2. **Frozen:** account is frozen, so DECLINE with `["ACCOUNT_FROZEN"]`, `matched_rules: []`, `actions: []`.
3. **Funds:** available balance < amount, so DECLINE with `["INSUFFICIENT_FUNDS"]`, `matched_rules: []`, `actions: []`.
4. **Rule engine** (Section 10).
5. **Hold capacity:** final decision is HOLD but this Dhaka hour is full, so decision becomes APPROVE and `reason_codes` becomes `["HOLD_CAPACITY_EXCEEDED"]`. `matched_rules` unchanged.
6. **Freeze:** final decision is DECLINE and ANY matched DECLINE rule has `freeze: true`, so `actions = [{"type":"FREEZE","account_id":<account_id>}]` and the account is frozen. Otherwise `actions = []`.
7. **Apply and store:** apply the money effect, set `balance_after`, store the response under its seq.

Money effects:
- APPROVE debits. HOLD reserves (lowers available balance). DECLINE changes nothing.
- Approved INTERNAL transfer credits the receiving account immediately. A held one credits it only if a LEGIT verdict arrives.
- Declines at steps 2/3 are stored like any response, and `balance_after` is the unchanged balance.

Hold capacity:
- At most `hold_capacity_per_hour` final HOLDs per Dhaka clock hour (hour bucket of the held event's `ts`).
- Only final HOLDs count. A HOLD turned into APPROVE at step 5 does not. Capacity never returns, even when a hold is resolved.

Analyst verdicts (`ANALYST_VERDICT`, always returns ACK):
- If your stored decision for `ref_seq` was HOLD and the hold is still open: FRAUD releases the reservation back to the sender. LEGIT captures it (final debit) and, for INTERNAL, credits the receiver.
- Every other case has no money effect: not a HOLD (including HOLD turned APPROVE), already resolved, never processed, given up, still in the future, or not a money event.
- A FRAUD verdict on a stored TRANSFER also marks its payee `counterparty.account_id` as confirmed fraud for the rest of the night, whatever was decided. Repeats change nothing. **[OPEN]** If `ref_seq` was never stored, mark nothing.

Freeze: permanent for the night, affects money-out only.

---

## 7. ORDERING, DUPLICATES AND LOST EVENTS

Rules of the grader: `seq` 1 is always SESSION_START and is sent alone (waits for ACK). The last seq is SESSION_END. Events can arrive out of order (stagger up to 100 ms), twice, or never. `gap_timeout_ms` is 1500. A late copy of a dropped event arrives at least 4 s after it was given up.

Algorithm (per session):
1. On arrival (after validation): if `seq` is in `responses`, same payload hash returns the stored response (status and body), different hash is 409 `PAYLOAD_MISMATCH`. Else if `seq < nextSeq` it is 409 `STALE_SEQ`. Else put it in `waiting` (a second copy of the same seq attaches to the same pending entry; a different payload is 409).
2. Drain loop under a per-session promise queue: while `waiting` has `nextSeq`, process it, store the response, resolve its HTTP request, increment `nextSeq`.
3. If `waiting` is non-empty but `nextSeq` is missing, start ONE timer for `gap_timeout_ms`. On fire, mark all missing seqs below the lowest waiting seq as skipped, advance, and resume draining. Clear the timer when the gap closes. **[OPEN]** This "skip all missing up to the lowest waiting" choice keeps the total wait bounded.
4. Duplicates return the **first** response exactly, even if rules changed since. This includes a stored 422.
5. Hash payload for comparison as canonical JSON **without `received_at`**.
6. Hard safety net: respond to any request still pending at about 7 s.
7. Events for an unknown session get an immediate 400, never buffered.

Concurrency: up to about 30 simultaneous requests, several nights at once. Seq order makes results deterministic. Keep money steps synchronous.

---

## 8. SESSION STATE (one object per `session_id`)

```
config                    SESSION_START config
accounts                  Map account_id -> { customerId, available, frozen }
nextSeq                   starts at 2 after SESSION_START
waiting                   Map seq -> { event, resolvers[] }
gapTimer
responses                 Map seq -> { status, body, payloadHash }   (includes 422 and error-free answers)
skipped                   Set of given-up seqs
history                   [{ seq, type, tsEpoch, ev }]  every valid, processed, non-duplicate event, in seq order,
                          whatever decision it got (declines and holds included)
holds                     Map seq -> { account, amount, receiver?, status: open|released|captured }
holdsByHour               Map dhakaHourBucket -> count of final HOLDs
fraudPayees               Set of counterparty.account_id
benAdds                   Map "customerId|payeeAccount" -> latest ts
ruleset                   { default, rules[] (enabled, sorted), factNames:Set }
queue                     promise chain (one event processed at a time)
```
Expire sessions about 2 hours after SESSION_END.

Time helpers: parse the fixed format by hand into epoch seconds. Dhaka is UTC+6, no DST. Dhaka hour = `floor(((epoch+21600) % 86400)/3600)`. Hour bucket = `floor((epoch+21600)/3600)`. Calendar day difference for `first_seen_days` is on Dhaka dates.

---

## 9. RULE COMPILER (LLM-assisted, deterministically verified)

### 9.1 Input and output
Each rule is `{id, priority, enabled, text}`. Only `text` is English. Output per rule (compiled form):
```json
{ "id": "...",
  "when": { "all": [ {"fact":"f.mins_since_sim_swap","op":"lte","value":60}, ... ] },
  "then": { "decision": "DECLINE", "reason": "ACCOUNT_TAKEOVER", "freeze": true },
  "stop": true }
```
Condition forms: `{fact, op, value}`, `{all:[...]}` (empty is true), `{any:[...]}` (empty is false), `{not: c}`. Max nesting 5. `freeze` only on DECLINE; not said means false. `stop` is always said.

### 9.2 Outcome words (extract these with regexes in JS and OVERRIDE the LLM)
| Part | Words |
|---|---|
| Decision | "approve it" / "hold it (for the analysts)" / "decline it" |
| Reason | "as an account takeover", "as mule activity", "as a social engineering scam", "as card testing", "as a dormant reactivation", "with no fraud reason" (NONE) |
| Freeze | "and freeze the account" present means true, else false |
| Stop | "don't check any further rules" = true, "keep checking the rest" = false |

The words "stop", "block", "reject", "flag", "allow" are never used for outcomes.

### 9.3 How the desk speaks (conventions every text follows)
- Names are never code names; everything is named by meaning, with enough detail to fit exactly one keyword. Outgoing payments are always said with their four kinds (transfers, MFS cash-outs, card payments, bill payments).
- Numbers are in digits, exactly. Open text values (memo words, names, places, categories, reset methods) are in double quotes, exactly. Enum values (rails, segments, age bands, entry modes, verdicts) may be said in plain words ("elderly customers", "aged 60 or more" means `"60+"`, "sent by RTGS").
- Types are named when they differ from the fact's type ("the number 1", "the string "7000"").
- Boundaries: `gte` = "X or more" / "at least X"; `lte` = "X or less" / "no more than X"; `gt` = "more than X"; `lt` = "less than X".
- `neq` = "is not equal to" / "is something other than". `not` = "it is not the case that ...", said once over the whole group. `is_missing` = "is missing or null". "Unless" is never used.
- Lists: "is one of" / "is none of" (also for one element). `contains_any` = "contains any of these, ignoring case: ...". Empty list: "one of an empty list of values, which is never true" (`in` is false, `not_in` is true). Empty group: "all of an empty list of conditions are met, which is always true".
- Grouping: "both ... and ...", "either ... or ...", "all of these: ...", "any one of these: ...", spoken lists ("three things: ...").
- A rule may mention something the table does not define (risk score, unsupported window). Emit a placeholder fact like `UNKNOWN.<slug>` that always reads as missing. Never compute it yourself.

### 9.4 LLM usage
- **Primary: Gemini Flash (thinking off), JSON-schema structured output, temperature 0. Fallback: Groq (JSON mode), temperature 0.** Per-call timeout about 3 s (`AbortController`). Total compile budget under about 6 s. Check actual quotas in the consoles.
- Prompt = compact keyword catalogue (Section 10 names and types, window families enumerated), the Section 9.3 conventions mapped to operators, and the Night 0 rule pair as examples. Output JSON only.
- One call per ruleset containing only **uncached** rules. Cache by SHA-256 of the rule text. On a failed check, retry only the failing rules (include the error), then switch provider.
- Compile when the RULES_UPDATE/SESSION_START is **served in seq order** (inside the session queue), so no later event can run during the compile.

### 9.5 Deterministic output checks (reject and retry on failure)
- Every `fact` is allowed: `event.*` path from the table, a built-in, or an `f.*` keyword with an allowed window, or the `UNKNOWN.*` placeholder.
- Operator and value agree: `in`/`not_in`/`contains_any` take arrays (contains_any strings), `gt/gte/lt/lte` take integers, `eq/neq` same JSON type as intended, `is_missing` ignores value.
- Nesting depth at most 5.
- **Every digit number and every double-quoted string in the text appears in the JSON value set.**
- Outcome fields (`decision`, `reason`, `freeze`, `stop`) overwritten by the regex extraction (Section 9.2). Log disagreements.

### 9.6 Failure policy
Never return 422. If a rule cannot be compiled after retries and fallback, compile it as never-matching (still ACK), log loudly, and continue. If the whole call fails, keep the previous ruleset for RULES_UPDATE (and use `default` with no rules for SESSION_START). The `default` and rule `id/priority/enabled` come from JSON and need no LLM.

---

## 10. RULE ENGINE AND KEYWORD TABLE

### 10.1 Evaluation
- Ruleset in force = the SESSION_START one, or the latest RULES_UPDATE before the event.
- Enabled rules sorted by `priority` ascending, ties by `id` ascending code-point order. Disabled rules are skipped entirely.
- Per money-out event that reaches step 4: compute ALL needed facts first (Section 5), then evaluate rules in order. Each match is appended to `matched_rules`. If the matching rule has `stop`, no later rule is evaluated. A non-matching stop rule has no effect.
- If no rule matches: use `ruleset.default` (`{decision, reason}`), `reason_codes: [default.reason]`, `matched_rules: []`.
- **[OPEN] Combining several matches.** The documents do not define it. **Default: final decision = most severe among matched rules (DECLINE > HOLD > APPROVE); `reason_codes` = reasons of matched rules in evaluation order, de-duplicated, `NONE` dropped unless nothing else remains (then `["NONE"]`).** Put this in ONE function, e.g. `combineOutcomes(matched, default)`, so it can be swapped. The alternative hypothesis is last-match-wins.

### 10.2 Operator semantics
| Op | Value | True when |
|---|---|---|
| `eq`, `neq` | same JSON type as the fact | equal / not equal. Strings case-sensitive, no trimming |
| `gt gte lt lte` | integer | numeric compare; the fact must be a number (booleans are NOT numbers) |
| `in`, `not_in` | array | fact equals one / none of the elements (element of different type never equals). Empty array: `in` false, `not_in` true |
| `contains_any` | array of strings | after NFC normalisation and lower-casing of both sides, the fact contains at least one element as a substring. Empty array false. Empty-string element matches any present string. Fact not a string is false |
| `is_missing` | ignored | fact missing or null |

**Master rule:** for every operator except `is_missing`, the leaf is **false** if the fact is missing, null, or of a type the operator or value does not accept. This includes `neq` and `not_in`. A surrounding `not` turns that false into true (intended). Anything not defined by the table counts as missing. A fact that does not apply to the event is missing. All numbers are whole and may exceed 32 bits (no bitwise operators).

### 10.3 Event fields `event.<path>`
The current event's field by dotted path; absent or null means missing; `""` is present. Arrays are not addressable. Defined paths:
`event.type`, `event.amount`, `event.account_id`, `event.customer.{id, segment, age_band, account_age_days, last_active_days, avg_monthly_out, home_geo}`, `event.geo`, `event.device_id`, `event.rail`, `event.memo`, `event.counterparty.{account_id, bank, name, first_seen}`, `event.agent_id`, `event.card_id`, `event.merchant.{id, category, country}`, `event.entry_mode`, `event.biller_category`, `event.source`, `event.source_country`, `event.success`, `event.old_device_id`, `event.new_device_id`, `event.method`, `event.beneficiary.{account_id, bank, name}`, `event.ref_seq`, `event.verdict`.

### 10.4 Built-in facts
| Fact | Value |
|---|---|
| `account.balance` | available balance of `account_id` just before this event (money-out only) |
| `txn.hour` | Dhaka hour 0-23 (money-out only) |
| `txn.geo_is_home` | `geo === customer.home_geo` (money-out events that carry a geo, else missing) |
| `txn.amount_pct_of_monthly_avg` | `floor(amount*100 / max(1, avg_monthly_out))` (money-out only) |
| `counterparty.is_new` | `first_seen` is null (TRANSFER only; missing on other events) |
| `counterparty.first_seen_days` | days from `first_seen` to this event's Dhaka date; missing if `first_seen` null (TRANSFER only) |
| `counterparty.confirmed_fraud` | payee in the confirmed-fraud set (TRANSFER only) |
| `counterparty.mins_since_beneficiary_add` | full minutes since this customer last added this payee as a beneficiary; missing if never (TRANSFER only) |

### 10.5 Feature computation rules (apply to every `f.*`)
1. History = every valid, non-duplicate event already processed in this night, in seq order, **whatever its decision**. Lost, invalid and duplicate events are not in it. The current event is not in history while computing, except where a feature says it counts if it qualifies.
2. Features see ALL history, including events from before the RULES_UPDATE that first reads them.
3. A past event counts only if it has the **same value as the current event at the feature's key**. If the current event has no value at the key, the feature is **missing (null)**, not 0. A past event with no value there never counts.
4. Window "W minutes before this event, both ends included" means past `ts` in `[t-W, t]`. "Minutes since" is whole minutes, rounded down.
5. Features are computed only for events that reach the rule engine.
6. "Distinct values" counts are type-tagged (`1` and `"1"` differ).

### 10.6 Feature catalogue (current counts = does the current event itself count if it qualifies)
Counts return 0 when nothing counts; max/last/mins return missing (null).

| Keyword | Computes | Event types | Key | Window | Current counts |
|---|---|---|---|---|---|
| `f.agents_90m` | distinct `agent_id` | MFS_CASHOUT | account_id | 90 | **yes** |
| `f.bills_20m` | count | BILL_PAY | account_id | 20 | no |
| `f.card_cnt_5m` | count | CARD_TXN | card_id | 5 | no |
| `f.card_count_10m` | count | CARD_TXN | card_id | 10 | no |
| `f.card_txn_15m` | count | CARD_TXN | card_id | 15 | no |
| `f.card_30m` | count | CARD_TXN | card_id | 30 | no |
| `f.card_max_30m` | max amount | CARD_TXN | card_id | 30 | no |
| `f.card_max_120m` | max amount | CARD_TXN | card_id | 120 | **yes** |
| `f.small_card_10m` | count where amount <= 100 | CARD_TXN | card_id | 10 | no |
| `f.cash_count_60m` | count | MFS_CASHOUT | customer.id | 60 | no |
| `f.cash_max_45m` | max amount | MFS_CASHOUT | account_id | 45 | no |
| `f.cashouts_10m` | count | MFS_CASHOUT | account_id | 10 | no |
| `f.cp_senders_30m` | distinct `event.account_id` | TRANSFER | counterparty.account_id | 30 | **yes** |
| `f.senders_15m` | distinct `event.account_id` | TRANSFER | counterparty.account_id | 15 | **yes** |
| `f.senders_to_cp_60m` | distinct `event.account_id` | TRANSFER | counterparty.account_id | 60 | **yes** |
| `f.payers_60m` | distinct `event.account_id` | TRANSFER | counterparty.account_id | 60 | no |
| `f.cust_amt_60m` | sum amount (events without amount skipped) | TRANSFER, LOGIN | customer.id | 60 | no |
| `f.dev_big_60m` | count where amount >= 10000 | TRANSFER, MFS_CASHOUT | device_id | 60 | no |
| `f.dev_fail_30m` | count where `success === false` | LOGIN | device_id | 30 | no |
| `f.dev_people_60m` | distinct `customer.id` | LOGIN, TRANSFER | device_id | 60 | no |
| `f.devices_60m` | distinct `device_id` | LOGIN | customer.id | 60 | no |
| `f.failed_25m` | count where `success === false` | LOGIN | customer.id | 25 | no |
| `f.failed_logins_{N}m`, N in 20, 30, 45, 60 | same as above | LOGIN | customer.id | N | no |
| `f.out_cnt_60m` | count | TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY | account_id | 60 | no |
| `f.out_count_{N}m`, N in 10, 15, 20, 25, 30 | count | the four out types | account_id | N | no |
| `f.out_sum_{N}m`, N in 15, 30, 60, 90 | sum amount | the four out types | account_id | N | no |
| `f.out_sum_30m_inc` | sum amount | the four out types | account_id | 30 | **yes** |
| `f.out_new_sum_90m` | sum amount where `counterparty.first_seen` missing/null | TRANSFER | account_id | 90 | no |
| `f.tr_max_60m` | max amount | TRANSFER | account_id | 60 | no |
| `f.last_memo` | `memo` of the LATEST earlier event (missing if that event has no memo) | TRANSFER | account_id | none | n/a |
| `f.last_out_memo` | same | TRANSFER, MFS_CASHOUT | account_id | none | n/a |
| `f.last_reset_method` | `method` of latest event | PASSWORD_RESET | customer.id | none | n/a |
| `f.new_device` | `new_device_id` of latest event | DEVICE_CHANGE | customer.id | none | n/a |
| `f.mins_since_sim_swap` | whole minutes since latest | SIM_SWAP | customer.id | none | n/a |
| `f.mins_since_device_change` | same | DEVICE_CHANGE | customer.id | none | n/a |
| `f.mins_since_reset` | same | PASSWORD_RESET | customer.id | none | n/a |
| `f.mins_since_fail` | same | LOGIN with `success === false` | customer.id | none | n/a |
| `f.mins_since_login` | same | LOGIN with `success === true` | customer.id | none | n/a |
| `f.mins_since_out` | same | the four out types | account_id | none | n/a |

Notes: the "key" of a past event means the field on that past event, and the current event must have the same field value. A feature whose key does not exist on the current event type is **null** (for example `f.card_30m` on a TRANSFER, `f.senders_15m` on a CARD_TXN). Define each feature once as data (`{types, key, filter, window, includeCurrent, agg, empty}`) and generate the `{N}` families from one definition.

---

## 11. NIGHT 0 (what it proves, expected checks)

File: `Night_Watch_Night_0.json`, session `S-014`, account `A-113` (balance 80000), customer `C-113`.
Replay in listed order. Wave `ooo` order `[4,3]` means seq 4 is sent first, seq 3 a few tens of ms later; both must wait and be processed as 3 then 4.

| Seq | Event | Expected |
|---|---|---|
| 1 | SESSION_START with rule R-ATO-02 | 200 ACK |
| 2 | LOGIN failed, 22:40 | 200 ACK |
| 3 | LOGIN failed, 23:03 (arrives after 4) | 200 ACK |
| 4 | SIM_SWAP 23:05 (arrives first) | 200 ACK |
| 5 | RULES_UPDATE adds R-ATO-03 (reads failed logins in 45 min, which includes earlier events) | 200 ACK |
| 6 | TRANSFER 15000, new payee, 23:20 | HOLD, `["ACCOUNT_TAKEOVER"]`, `matched_rules ["R-ATO-03"]`, `actions []`, `balance_after 65000`, facts: `f.mins_since_sim_swap 15`, `counterparty.is_new true`, `f.out_count_10m 0`, `f.failed_logins_45m 2` |
| 7 | SESSION_END | 200 ACK |

R-ATO-02 did not match (amount < 50000 and `out_count_10m` is 0). Its facts are still returned.

Compiled form of the two R-2 rules (reference for the compiler tests):
- `R-ATO-02`: all of `f.mins_since_sim_swap lte 60`, `counterparty.is_new eq true`, any of (`event.amount gte 50000`, `f.out_count_10m gte 1`); then DECLINE, ACCOUNT_TAKEOVER, freeze true; stop true.
- `R-ATO-03`: all of `f.failed_logins_45m gte 2`, `f.mins_since_sim_swap lte 60`; then HOLD, ACCOUNT_TAKEOVER; stop false.

Night 0 is NOT the test set (hidden nights use other accounts, rulesets, thresholds, wording).

---

## 12. PROJECT STRUCTURE

```
nightwatch/
  package.json            engines node>=20; deps: express only; scripts: start, test, replay
  .gitignore              node_modules, .env
  server.js               routes, raw body parse, error handler, PORT
  src/
    validate.js           per-type schema validation -> 400 codes
    time.js               timestamp parse, Dhaka hour/date/bucket
    session.js            store, waiting room, drain loop, gap timer, duplicates, stale
    pipeline.js           money steps, holds, verdicts, freeze, balance_after, explanation
    engine.js             condition evaluator + combineOutcomes()
    features.js           data-driven registry for all built-ins and f.* facts
    compiler/
      index.js            orchestration, cache, retry, fallback, best-effort policy
      prompt.js           keyword catalogue, conventions, few-shot examples
      llm.js              Gemini + Groq clients (fetch + timeout)
      outcome.js          regex extraction of decision/reason/freeze/stop
      checks.js           output validation (Section 9.5)
  test/
    night0.replay.js      wave-aware replay with field-by-field diff
    engine.test.js        strict-type table
    features.test.js      each feature, window boundaries, missing keys
    nights.test.js        custom mini-nights (Section 13)
    compiler.test.js      paraphrase set vs expected JSON
  data/Night_Watch_Night_0.json
  docs/                   the official PDFs
  README.md
```

---

## 13. IMPLEMENTATION PHASES (do in order; stop and test at each acceptance line)

**Phase 1 (about 20 min): skeleton and deploy.** Express app, `/health`, `.gitignore`, `package.json`. Push to GitHub, deploy on Render (build `npm install`, start `node server.js`), set env vars. *Accept:* the public `/health` returns 200.

**Phase 2 (about 40 min): validation, ordering, idempotency (engine stubbed).** `time.js`, `validate.js`, `session.js`. Every non-money event returns the plain ACK. Replay harness. *Accept:* Night 0 ACK deliveries pass including the `ooo` wave, a dropped-seq test gives a 1.5 s wait then `STALE_SEQ` on a late copy, duplicate and mismatch tests pass.

**Phase 3 (about 45 min): money pipeline and ledger.** `pipeline.js`: frozen, funds, capacity, holds, verdicts, INTERNAL credit, `balance_after`, `explanation`. Use a hard-coded fake rule list for now. *Accept:* 30 parallel withdrawals on one account approve exactly the affordable ones; hold, FRAUD release, LEGIT capture and capacity tests pass.

**Phase 4 (about 45 min): features, engine.** `features.js` registry, `engine.js`, `combineOutcomes()`. Hand-write the compiled Night 0 rules as JSON fixtures. *Accept:* Night 0 seq 6 matches exactly (decision, reason, matched, balance, all four facts). Unit tests for strict types and each feature including null-vs-0.

**Phase 5 (about 45 min): compiler.** Section 9 in full. *Accept:* the three known rule texts compile to JSON equivalent to Section 11; 20 or more paraphrases (written with the Section 9.3 conventions) pass; failure paths never yield 422.

**Phase 6 (about 30 min): hardening and live test.** Custom mini-nights, load test (several sessions x 30 concurrent), unhandled-error guards, session expiry. Re-run replay against the live Render URL. *Accept:* all tests green on the deployed URL.

**Phase 7 (remaining): submit.** README, final deploy, confirm env vars, set an external uptime pinger so Render free tier does not sleep during the 48-hour window, submit base URL and repo.

If time runs short, cut in this order: explanation text quality, rare features, extra paraphrase tests. Never cut ordering, idempotency, ledger or the compiler checks.

### Custom mini-night checklist (Phase 3 to 6)
- 30 parallel money-out requests, same account, near-exact balance
- dropped seq, then late copy 4 s later (`STALE_SEQ`)
- duplicate after a RULES_UPDATE (original response returned)
- same seq, different payload (409)
- hold capacity across two Dhaka hours; HOLD converted to APPROVE then a verdict (no effect)
- FRAUD verdict then a later transfer to that payee (`counterparty.confirmed_fraud`)
- INTERNAL transfer approved, and held then LEGIT
- freeze, then a later debit (`ACCOUNT_FROZEN`) and a later credit (allowed)
- feature that reads pre-update history
- each invalid payload class, one problem each, then a valid event with the same seq
- same account id used in two sessions (isolation)

---

## 14. RISK REGISTER

1. **[OPEN] Multi-match combination and reason_codes** (Section 10.1). Single swappable function. Report the assumption to the user.
2. **Compiler errors or LLM rate limits.** Cache, fallback provider, short timeouts, never 422.
3. **8 s limit.** Gap wait plus compile time. Hard 7 s safety net.
4. **Duplicates.** `received_at` excluded from the hash; duplicate of a waiting seq must resolve with the original; store and replay everything including compile fallbacks.
5. **Hosting.** Free Render sleeps; mid-night restart loses state. Use external pinger, `PORT`, error guards.
6. **Feature traps.** Current-event inclusion (six features), null vs 0 when the key is absent, `f.last_memo` uses the latest event only, type-tagged distinct counts.
7. **Type traps.** Booleans vs numbers, empty-string `contains_any`, `neq`/`not_in` on missing, `true > 0` coercion.
8. **Facts echo.** Include facts for short-circuited rules; exclude `event.*` and disabled rules.
9. **Verdict edge cases.** HOLD turned APPROVE, repeat verdict, future or skipped `ref_seq`, `confirmed_fraud` set even when not held.
10. **State leaks.** Nothing shared across sessions.
11. **Memory growth.** Expire old sessions.

---

## 15. FINAL REPORT (what to tell the user when done)

- Which phases pass, with the test output.
- The deployed base URL and the commit hash.
- Every **[OPEN]** assumption actually used (especially Section 10.1 and the gap-skip behaviour).
- Any rule texts the compiler could only handle best-effort.
- Environment variables to set on Render: `GEMINI_API_KEY`, `GROQ_API_KEY` (and `PORT` is provided automatically).
