// Express application: routes (GET /health, POST /decide) and server startup.
// This file only parses, validates and routes. Sequencing, banking, rules and
// compilation live in the other modules (see the INTEGRATION CONTRACT below).
//
// INTEGRATION CONTRACT (functions the other modules must export)
//   session.js
//     getSession(sessionId)        -> session object | undefined          (sync)
//     createSession(startEvent)    -> session object, registered by id    (sync; called only for a
//                                     valid SESSION_START whose session does not exist yet)
//     hasAccount(session, accountId) -> boolean                           (sync)
//   sequencing.js
//     submitEvent(session, event)  -> Promise<{ status, body }>
//                                     Does duplicate / PAYLOAD_MISMATCH / STALE_SEQ checks, buffering,
//                                     gap timeout and in-order processing (it calls pipeline.processEvent).
//                                     Returns 200 bodies, 409 {error}, and 422 {error:'COMPILATION_FAILED'}
//                                     exactly as they must go on the wire. The server sends them unchanged.
//   pipeline.js
//     processEvent(session, event) -> { status, body } | Promise<{ status, body }>
//                                     Called by sequencing.js only, in seq order, through the
//                                     processor built in processor.js (which compiles rules first).
//   engine.js / features.js / compiler/index.js are used by pipeline.js, never by this file.
import express from 'express';
import { pathToFileURL } from 'node:url';
import { parseBody, validateEvent, validateAccounts, unknownSession } from './validate.js';
import * as sessionModule from './session.js';
import * as sequencingModule from './sequencing.js';
import { createProcessor } from './processor.js';

const processor = createProcessor();

const defaultDeps = {
  // Looked up lazily so the server still loads while a module is a placeholder.
  getSession: (id) => sessionModule.getSession(id),
  createSession: (event) => sessionModule.createSession(event),
  hasAccount: (session, accountId) => sessionModule.hasAccount(session, accountId),
  submitEvent: (session, event) => sequencingModule.submitEvent(session, event, processor),
};

function sendError(res, result) {
  res.status(result.status).json({ error: result.error });
}

function isProcessingResult(r) {
  return r && Number.isInteger(r.status) && r.status >= 200 && r.status <= 599 && r.body !== undefined;
}

/** Build the Express app. `deps` lets tests replace the processing layer. */
export function createApp(deps = {}) {
  const d = { ...defaultDeps, ...deps };
  const app = express();
  app.disable('x-powered-by');

  // Read the body as raw text for every content type so we control every parse error.
  app.use(express.text({ type: () => true, limit: '1mb' }));

  app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.post('/decide', async (req, res) => {
    try {
      const raw = typeof req.body === 'string' ? req.body : '';

      const parsed = parseBody(raw);
      if (!parsed.ok) return sendError(res, parsed);

      const valid = validateEvent(parsed.value);
      if (!valid.ok) return sendError(res, valid);
      const event = valid.event;

      let session = d.getSession(event.session_id);
      if (!session && event.type === 'SESSION_START') session = d.createSession(event);
      if (!session) return sendError(res, unknownSession(event.session_id));

      if (event.type !== 'SESSION_START') {
        const accounts = validateAccounts(event, (id) => d.hasAccount(session, id));
        if (!accounts.ok) return sendError(res, accounts);
      }

      const result = await d.submitEvent(session, event);
      if (!isProcessingResult(result)) throw new Error('submitEvent returned no { status, body }');
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error('[decide] unexpected error:', err && err.message ? err.message : err);
      return res.status(500).json({ error: 'INTERNAL_ERROR' });
    }
  });

  // Unknown routes and unreadable bodies (e.g. too large) never crash the app.
  app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.status >= 400 && err.status < 500) {
      return res.status(400).json({ error: 'MALFORMED_JSON' });
    }
    console.error('[server] unexpected error:', err && err.message ? err.message : err);
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  });

  return app;
}

export function startServer(port = process.env.PORT || 3000) {
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
  const server = createApp().listen(port, '0.0.0.0', () => {
    console.log(`Night Watch listening on port ${server.address().port}`);
  });
  return server;
}

// Start when run directly (npm start); importing this file (tests) does not start a server.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.loadEnvFile('.env'); } catch { /* no .env file: use the real environment */ }
  startServer();
}
