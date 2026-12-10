# Night Watch — Real-Time Banking Fraud Rule Engine

**RUET CSE Fest 2K27 · Byte City AI Hackathon · Mission 01**

Night Watch is a real-time banking fraud detection API built with Node.js (ES Modules) and Express.js. In simulated banking nights, customer events arrive over `POST /decide` out of order, duplicated, or late while risk analysts update fraud rules mid-night in plain English. Night Watch reconstructs each session's exact event sequence, uses an LLM-assisted compiler (**Gemini Flash** primary, **Groq** fallback) to translate English rule texts into validated JSON, and executes every transaction decision (`APPROVE`, `HOLD`, `DECLINE`) and balance update deterministically in JavaScript so no LLM ever directly decides a financial outcome.

---

## Key Features

- **Real-Time Event-Driven Fraud Detection:** Processes 15 banking and activity event types synchronously over `POST /decide`.
- **Natural-Language Rule Compilation:** Translates spoken-English fraud rules on `SESSION_START` and `RULES_UPDATE` into validated AST JSON, with SHA-256 text caching.
- **Gemini Primary & Groq Fallback:** Attempts Gemini Flash first (temperature `0`, thinking disabled, `AbortController` timeout) and falls back to Groq on failure or timeout.
- **Deterministic JavaScript Rule Evaluation:** Evaluates rules by ascending `(priority, id)` order with strict JSON type checking (booleans are never coerced to numbers) and `stop` control.
- **Out-of-Order Event Handling:** Buffers future sequence numbers per session and drains them in strict `seq` order, skipping lost sequences after `gap_timeout_ms`.
- **Duplicate Detection & Idempotency:** Hashes payloads (excluding `received_at`) to return exact original responses for duplicates and `409 PAYLOAD_MISMATCH` / `409 STALE_SEQ` on conflicts or late arrivals.
- **Transaction Approval, Rejection & Holds:** Enforces frozen-account and sufficient-funds checks before rule evaluation, reserving funds on `HOLD` and enforcing Dhaka (`UTC+06:00`) hourly hold capacity.
- **Account Freezing:** Permanently freezes accounts for the remainder of the session when a final `DECLINE` matches a rule with `freeze: true` (while still crediting incoming money).
- **Analyst Verdict Processing:** Handles `ANALYST_VERDICT` (`FRAUD` / `LEGIT`) to release or capture open holds, settle held `INTERNAL` transfers, and track confirmed-fraud counterparties.
- **Session Isolation:** Keeps all accounts, balances, holds, history, and rulesets in isolated per-`session_id` in-memory state.
- **Concurrent Transaction Handling:** Serializes per-session mutations through a promise queue with synchronous balance updates to prevent overdrafts under concurrent bursts.
- **Historical Features & Built-in Facts:** Computes all 8 built-in facts and 49 time-window/historical `f.*` features across the session's processed history (including pre-`RULES_UPDATE` events).

---

## Tech Stack & AI Tools

- **Runtime:** Node.js (`>= 20`, ES Modules)
- **Web Framework:** Express.js (`express` — sole runtime dependency)
- **Testing:** Node.js built-in test runner (`node:test`) and **Postman**
- **Deployment:** **Render**
- **AI Models / LLM Providers:** GPT, Gemini Flash (primary rule compiler), Groq (fallback rule compiler)
- **Coding Assistants:** Google Antigravity, Claude Code

---

## Architecture

```mermaid
flowchart TD
    A["Client / Grader (POST /decide)"] --> B["src/server.js (Express App)"]
    B --> C["src/validate.js (Schema & Field Validation -> 400)"]
    C --> D["src/session.js (Per-Session State Lookup / Creation)"]
    D --> E["src/sequencing.js (Per-Session Queue, OOO Buffer, Duplicates -> 409)"]
    E --> F["src/processor.js (Compilation Glue)"]
    F -->|SESSION_START / RULES_UPDATE| G["src/compiler/ (LLM Translation + Deterministic Checks)"]
    F -->|All Valid Sequenced Events| H["src/pipeline.js (Money-In, Freeze, Funds, Capacity, Verdicts)"]
    H --> I["src/engine.js (Priority Sort, Strict Operators, Stop)"]
    I --> J["src/features.js (8 Built-In Facts + 49 Historical Features)"]
```

### Processing Stages
1. **HTTP & Validation (`src/server.js`, `src/validate.js`):** Parses raw request bodies and validates envelopes, event types, required fields, and session/account existence before buffering.
2. **Session & Sequencing (`src/session.js`, `src/sequencing.js`):** Isolates state per `session_id`, queues requests per session, buffers out-of-order events, deduplicates by payload hash (ignoring `received_at`), and enforces `gap_timeout_ms`.
3. **LLM Rule Compilation (`src/processor.js`, `src/compiler/`):** On `SESSION_START` and `RULES_UPDATE`, translates English rule texts into JSON via Gemini/Groq, extracts outcomes deterministically (`outcome.js`), and validates AST structure, operators, depth, and literals (`checks.js`).
4. **Deterministic Banking & Rules (`src/pipeline.js`, `src/engine.js`, `src/features.js`):** Executes money-in credits, frozen-account checks, funds checks, rule evaluation, Dhaka-hour hold capacity, freeze actions, `INTERNAL` transfers, and `ANALYST_VERDICT` updates synchronously in JavaScript.

> **LLM vs. Deterministic Boundary:** LLMs are invoked **only** when rulesets arrive (`SESSION_START` / `RULES_UPDATE`) and only to produce validated rule ASTs. All money-in/money-out decisions and balance mutations are 100% deterministic JavaScript.

---

## Repository Structure

```text
.
├── Night_Watch_Night_0.json             # Official Night 0 (P-03) practice fixture
├── Night_Watch_Problem_Statement.pdf    # Official problem statement & API contract
├── Night_Watch_Rule_Language.pdf        # Official rule language & keyword table
├── README.md                            # Project documentation
└── night-watch/
    ├── package.json                     # Node >=20, ESM, express-only dependency
    ├── package-lock.json
    ├── README.md                        # Package-level quick reference
    ├── data/
    │   └── Night_Watch_Night_0.json     # Night 0 fixture used by tests & replay
    ├── src/
    │   ├── server.js                    # Express app (GET /health, POST /decide)
    │   ├── validate.js                  # Stateless schema & field validation
    │   ├── session.js                   # Isolated per-session state & accounts
    │   ├── sequencing.js                # Ordering, buffering, duplicates, gap timer
    │   ├── processor.js                 # Sequencing-to-pipeline + compiler glue
    │   ├── pipeline.js                  # Bank mechanics, holds, freezes, verdicts
    │   ├── engine.js                    # Rule evaluation, strict types & outcomes
    │   ├── features.js                  # 8 built-in facts + 49 historical features
    │   └── compiler/
    │       ├── index.js                 # Orchestration, SHA-256 cache, retry, fallback
    │       ├── prompt.js                # Keyword catalogue & conventions prompt
    │       ├── llm.js                   # Gemini & Groq HTTP clients with timeouts
    │       ├── checks.js                # Deterministic AST, type & literal checks
    │       └── outcome.js               # Regex outcome extraction & compile result
    └── tests/
        ├── validation.test.js           # Request & schema validation tests
        ├── server.test.js               # HTTP routing, errors & crash-safety tests
        ├── sequencing.test.js           # Sequencing tests
        ├── features.test.js             # Built-in facts, 49 features & window tests
        ├── engine.test.js               # Operators, strict types, sorting & stop tests
        ├── pipeline.test.js             # Ledger, holds, verdicts & Night 0 tests
        ├── integration.test.js          # Full HTTP Night 0 E2E replay (mocked LLM)
        └── night0.replay.js             # Standalone Night 0 replay vs live server
```

---

## Installation & Setup

### 1. Prerequisites
- **Node.js** `>= 20` (with `process.loadEnvFile` support for `.env` loading when starting `src/server.js`)
- **npm**
- At least one LLM API key for rule compilation (`GEMINI_API_KEY` and/or `GROQ_API_KEY`)

### 2. Clone & Enter the Project Directory
```bash
git clone <your-repository-url>
cd night-watch
```

### 3. Install Dependencies
```bash
npm install
```

### 4. Configure Environment Variables
Create a `.env` file inside `night-watch/` (`.env` is git-ignored; never commit real API keys):
```env
PORT=3000
GEMINI_API_KEY=your_gemini_api_key
GROQ_API_KEY=your_groq_api_key
```
When started directly via `npm start` (`node src/server.js`), `src/server.js` explicitly calls `process.loadEnvFile('.env')` in a `try/catch` block—if `.env` is absent (such as in hosted environments), it falls back to the process environment variables.

### 5. Start the Server
```bash
npm start
```
The server binds to `0.0.0.0` on `process.env.PORT` (default `3000`).

### 6. Verify Health
```bash
curl -s http://127.0.0.1:3000/health
```
Guaranteed response (`200 OK`):
```json
{"status":"ok"}
```

---

## API Usage Examples

### `GET /health`
Returns `200` with `{"status":"ok"}`.

### `POST /decide`
Accepts one banking event JSON object and synchronously returns the decision JSON.

**Important Envelope Fields:**
- `session_id` (string): Isolated night identifier.
- `seq` (positive integer): Strictly ordered event sequence number (`1` is always `SESSION_START`).
- `type` (string): One of the 15 supported event types (`SESSION_START`, `SESSION_END`, `RULES_UPDATE`, `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`, `SALARY_CREDIT`, `REMITTANCE_IN`, `LOGIN`, `DEVICE_CHANGE`, `SIM_SWAP`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `ANALYST_VERDICT`).
- `ts` (string): Event occurrence timestamp in `YYYY-MM-DDTHH:MM:SS+06:00` (Dhaka time).
- `received_at` (string): Server receipt timestamp in `YYYY-MM-DDTHH:MM:SS+06:00` (excluded from payload hashing and never used in decisions).

#### Example 1: `SESSION_START`
```bash
curl -s -X POST http://127.0.0.1:3000/decide \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "S-100",
    "seq": 1,
    "type": "SESSION_START",
    "ts": "2026-12-10T22:30:00+06:00",
    "received_at": "2026-12-10T22:30:00+06:00",
    "config": {
      "night_start": "2026-12-10T22:30:00+06:00",
      "night_end": "2026-12-11T04:00:00+06:00",
      "hold_capacity_per_hour": 5,
      "gap_timeout_ms": 1500,
      "accounts": [
        { "account_id": "A-100", "customer_id": "C-100", "balance": 80000 }
      ],
      "rules": {
        "version": "R-1",
        "default": { "decision": "APPROVE", "reason": "NONE" },
        "rules": []
      }
    }
  }'
```
Guaranteed response when `SESSION_START` succeeds (`200 OK`):
```json
{
  "decision": "ACK",
  "reason_codes": ["NONE"],
  "matched_rules": [],
  "actions": []
}
```

#### Example 2: `TRANSFER` (Money-Out)
```bash
curl -s -X POST http://127.0.0.1:3000/decide \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "S-100",
    "seq": 2,
    "type": "TRANSFER",
    "ts": "2026-12-10T22:35:00+06:00",
    "received_at": "2026-12-10T22:35:01+06:00",
    "customer": {
      "id": "C-100",
      "segment": "SALARIED",
      "age_band": "26-35",
      "account_age_days": 365,
      "last_active_days": 1,
      "avg_monthly_out": 30000,
      "home_geo": "Dhaka"
    },
    "account_id": "A-100",
    "amount": 15000,
    "rail": "NPSB",
    "device_id": "D-1",
    "geo": "Dhaka",
    "counterparty": {
      "account_id": "X-771",
      "bank": "Eastern Bank",
      "name": "Rakib Traders",
      "first_seen": null
    },
    "memo": "invoice"
  }'
```
Illustrative response (`200 OK` — exact `decision`, `reason_codes`, `matched_rules`, `balance_after`, and `facts` depend on the session's active compiled rules and prior history):
```json
{
  "decision": "APPROVE",
  "reason_codes": ["NONE"],
  "matched_rules": [],
  "actions": [],
  "balance_after": 65000,
  "facts": {},
  "explanation": "APPROVE (NONE)."
}
```

### Error Responses
- `400`: `MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`
- `409`: `PAYLOAD_MISMATCH`, `STALE_SEQ`
- `422`: `COMPILATION_FAILED` (returned by `src/pipeline.js` when rule compilation fails on `SESSION_START` or `RULES_UPDATE`)

---

## Deployment (Render)

Configured for **Render** Web Service deployment:
- **Root Directory:** `night-watch`
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Environment Variables:** Configure `GEMINI_API_KEY` and `GROQ_API_KEY` in the Render dashboard (`PORT` is automatically injected by Render).

---

## Testing

### Automated Unit & Integration Tests
Run the full `node:test` suite from `night-watch/`:
```bash
npm test
```
This runs `node --test tests/`, covering request validation, Express routing/error handling, built-in facts, all 49 historical features, rule-engine operators/strict types, banking pipeline mechanics, and end-to-end Night 0 replay (with mocked LLM in `tests/integration.test.js`).

### Night 0 Live Replay
To replay `data/Night_Watch_Night_0.json` against a running server (requires `GEMINI_API_KEY` or `GROQ_API_KEY` for live English rule compilation):
```bash
# Terminal 1
npm start

# Terminal 2
npm run replay
```

### Postman API Testing
The API (`GET /health` and `POST /decide`) was also tested using **Postman** against the local server across all 15 event types, validation error codes, sequencing/idempotency scenarios, banking flows, and concurrent withdrawal bursts.
