# Night Watch

Real-time rule engine API for the RUET CSE Fest 2K27 Byte City AI Hackathon, Mission 01. It exposes `GET /health` and `POST /decide`, and answers every banking event of a simulated night deterministically.

## Stack
Node.js (>=20), Express, ES modules, `node:test`. Rule text is translated to JSON by Gemini/Groq; all decisions are plain JavaScript.

## Install
```
npm install
```

## Environment
Copy `.env.example` to `.env` and fill in `PORT`, `GEMINI_API_KEY`, `GROQ_API_KEY`. `.env` is git-ignored; never commit keys.

## Run
```
npm start
```

## Test
```
npm test          # built-in node:test runner
npm run replay    # Night 0 replay (server must be running)
```

## Modules
| File | Responsibility |
|---|---|
| `src/server.js` | Express app, routes, startup |
| `src/validate.js` | Request and event validation |
| `src/session.js` | Session and account state |
| `src/sequencing.js` | Ordering, buffering, duplicates, gap timeout |
| `src/pipeline.js` | Banking transaction processing |
| `src/engine.js` | Deterministic rule evaluation |
| `src/features.js` | Built-in facts and historical features |
| `src/compiler/index.js` | Rule compilation interface |
| `src/compiler/prompt.js` | LLM prompt construction |
| `src/compiler/llm.js` | Gemini/Groq integration |
| `src/compiler/checks.js` | Compiled ruleset validation |
| `src/compiler/outcome.js` | Outcome extraction, compile success/failure handling |

## Team contributions
- TODO: name, role

## AI tools disclosure
- TODO: list AI tools used and for what
