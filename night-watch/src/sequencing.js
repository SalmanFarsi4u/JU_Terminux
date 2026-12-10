// Event ordering: buffering, duplicate handling, stale seqs and gap timeout.
// This module contains NO banking or rule-evaluation logic.

import { createHash } from 'node:crypto';

const DEFAULT_GAP_TIMEOUT_MS = 1500;

/**
 * Callback contract for the injected event processor:
 *
 * @callback EventProcessor
 * @param {object} session - Isolated per-session state created by `createSession`.
 * @param {object} event - Validated event object, delivered strictly in ascending `seq` order.
 * @returns {Promise<{status: number, body: object}>|{status: number, body: object}}
 *   Must return the HTTP status (e.g. 200 or 422) and JSON response body.
 *   Implementations may be synchronous or async, but money/balance updates
 *   should remain synchronous within a single event step.
 *   The processor must NOT mutate `session.nextSeq`, `session.waiting`,
 *   `session.responses`, or `session.skipped`.
 */

/**
 * Recursively serialize a value into deterministic canonical JSON.
 * Object keys are sorted in ascending code-point order.
 * Undefined object properties are omitted to match JSON.stringify semantics.
 *
 * @param {*} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? 'null' : canonicalJson(item)
    );
    return `[${items.join(',')}]`;
  }

  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    const prop = value[key];
    if (prop === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * Compute a deterministic SHA-256 hash of an event payload,
 * excluding `received_at` while preserving all other fields.
 *
 * @param {object} event
 * @returns {string} Hex-encoded SHA-256 digest.
 */
export function hashEventPayload(event) {
  if (!event || typeof event !== 'object') {
    throw new Error('Event must be an object');
  }

  const sanitized = {};
  for (const key of Object.keys(event)) {
    if (key === 'received_at') continue;
    sanitized[key] = event[key];
  }

  return createHash('sha256').update(canonicalJson(sanitized)).digest('hex');
}

/**
 * Retrieve a previously stored response for a given sequence number.
 *
 * @param {object} session
 * @param {number} seq
 * @returns {{status: number, body: object, payloadHash: string}|null}
 */
export function getStoredResponse(session, seq) {
  return session.responses.get(seq) ?? null;
}

/**
 * Store a completed response (status, body, and payloadHash) under `seq`.
 *
 * @param {object} session
 * @param {number} seq
 * @param {number} status
 * @param {object} body
 * @param {string} payloadHash
 */
export function storeResponse(session, seq, status, body, payloadHash) {
  session.responses.set(seq, { status, body, payloadHash });
}

/**
 * Clear any active gap timer on the session.
 *
 * @param {object} session
 */
export function clearGapTimer(session) {
  if (session.gapTimer !== null) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
}

/**
 * Serialize an operation onto the session's per-session promise queue.
 * Ensures two concurrent requests for the same session cannot interleave
 * sequence state mutations, while allowing independent sessions to run in parallel.
 *
 * @param {object} session
 * @param {Function} task
 * @returns {Promise<*>}
 */
function enqueueSessionTask(session, task) {
  const run = session.queue.then(() => task());
  // Keep the queue chain alive even if a single task rejects.
  session.queue = run.catch(() => {});
  return run;
}

/**
 * Resolve the configured gap timeout for a session.
 *
 * @param {object} session
 * @param {object} options
 * @returns {number}
 */
function resolveGapTimeoutMs(session, options) {
  if (typeof options?.gapTimeoutMs === 'number' && options.gapTimeoutMs >= 0) {
    return options.gapTimeoutMs;
  }
  const configured = session?.config?.gap_timeout_ms;
  if (typeof configured === 'number' && configured >= 0) {
    return configured;
  }
  return DEFAULT_GAP_TIMEOUT_MS;
}

/**
 * Arm the single gap timer for a session when `waiting` is non-empty
 * and `nextSeq` has not arrived yet.
 *
 * @param {object} session
 * @param {EventProcessor} processEvent
 * @param {number} gapTimeoutMs
 */
function armGapTimer(session, processEvent, gapTimeoutMs) {
  if (session.gapTimer !== null || session.waiting.size === 0) {
    return;
  }

  const timer = setTimeout(() => {
    session.gapTimer = null;
    enqueueSessionTask(session, () =>
      handleGapTimeout(session, processEvent, gapTimeoutMs)
    ).catch(() => {});
  }, gapTimeoutMs);

  session.gapTimer = timer;
}

/**
 * Handle gap timeout expiration inside the per-session queue:
 * mark all missing sequence numbers below the lowest waiting seq as skipped,
 * advance `nextSeq`, and resume draining buffered events.
 *
 * @param {object} session
 * @param {EventProcessor} processEvent
 * @param {number} gapTimeoutMs
 */
async function handleGapTimeout(session, processEvent, gapTimeoutMs) {
  if (session.waiting.size === 0) {
    return;
  }

  let lowestWaitingSeq = Infinity;
  for (const seq of session.waiting.keys()) {
    if (seq < lowestWaitingSeq) {
      lowestWaitingSeq = seq;
    }
  }

  if (lowestWaitingSeq > session.nextSeq) {
    for (let s = session.nextSeq; s < lowestWaitingSeq; s++) {
      session.skipped.add(s);
    }
    session.nextSeq = lowestWaitingSeq;
  }

  await drainSession(session, processEvent, gapTimeoutMs);
}

/**
 * Drain contiguous buffered events starting at `session.nextSeq`.
 * Must be called from inside `enqueueSessionTask`.
 *
 * @param {object} session
 * @param {EventProcessor} processEvent
 * @param {number} gapTimeoutMs
 */
async function drainSession(session, processEvent, gapTimeoutMs) {
  while (session.waiting.has(session.nextSeq)) {
    clearGapTimer(session);

    const seq = session.nextSeq;
    const entry = session.waiting.get(seq);
    session.waiting.delete(seq);

    try {
      const result = await Promise.resolve(processEvent(session, entry.event));
      const status = typeof result?.status === 'number' ? result.status : 200;
      const body = result && 'body' in result ? result.body : result;

      storeResponse(session, seq, status, body, entry.payloadHash);
      session.nextSeq = seq + 1;

      const response = { status, body };
      for (const waiter of entry.waiters) {
        waiter.resolve(response);
      }
    } catch (err) {
      session.nextSeq = seq + 1;
      for (const waiter of entry.waiters) {
        waiter.reject(err);
      }
    }
  }

  if (session.waiting.size > 0 && session.gapTimer === null) {
    armGapTimer(session, processEvent, gapTimeoutMs);
  }
}

/**
 * Create a deferred promise with exposed resolve/reject callbacks.
 *
 * @returns {{promise: Promise<object>, resolve: Function, reject: Function}}
 */
function createWaiter() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Submit a validated event for per-session sequencing and processing.
 *
 * - Enforces strict ascending `seq` order using `session.nextSeq`.
 * - Buffers out-of-order events in `session.waiting` until missing seqs arrive
 *   or `gap_timeout_ms` expires.
 * - Returns the original stored response for identical duplicate events.
 * - Returns HTTP 409 `PAYLOAD_MISMATCH` if `seq` was already seen (stored or waiting)
 *   with a different payload hash.
 * - Returns HTTP 409 `STALE_SEQ` if `seq` was already skipped or precedes `nextSeq`
 *   without a stored response.
 * - Resolves all concurrent duplicate requests for a waiting `seq` together.
 *
 * @param {object} session - Session state object from `createSession`.
 * @param {object} event - Validated event with `seq`.
 * @param {EventProcessor} processEvent - Injected callback `(session, event) => { status, body }`.
 * @param {object} [options] - Optional overrides: `{ gapTimeoutMs, requestTimeoutMs }`.
 * @returns {Promise<{status: number, body: object}>}
 */
export async function submitEvent(session, event, processEvent, options = {}) {
  let processor = processEvent;
  let opts = options;
  if (typeof processEvent === 'object' && processEvent !== null && typeof options !== 'function') {
    opts = processEvent;
    processor = opts.processEvent;
  }

  if (!session || typeof session !== 'object' || !(session.waiting instanceof Map)) {
    throw new Error('Valid session object is required');
  }
  if (!event || typeof event !== 'object' || !Number.isInteger(event.seq)) {
    throw new Error('Valid event object with integer seq is required');
  }
  if (typeof processor !== 'function') {
    throw new Error('processEvent callback function is required');
  }

  const seq = event.seq;
  const payloadHash = hashEventPayload(event);
  const gapTimeoutMs = resolveGapTimeoutMs(session, opts);

  const registration = await enqueueSessionTask(session, async () => {
    const stored = getStoredResponse(session, seq);
    if (stored !== null) {
      if (stored.payloadHash === payloadHash) {
        return { immediate: { status: stored.status, body: stored.body } };
      }
      return {
        immediate: { status: 409, body: { error: 'PAYLOAD_MISMATCH' } },
      };
    }

    if (session.skipped.has(seq) || seq < session.nextSeq) {
      return {
        immediate: { status: 409, body: { error: 'STALE_SEQ' } },
      };
    }

    const existingWaiting = session.waiting.get(seq);
    if (existingWaiting) {
      if (existingWaiting.payloadHash !== payloadHash) {
        return {
          immediate: { status: 409, body: { error: 'PAYLOAD_MISMATCH' } },
        };
      }
      const waiter = createWaiter();
      existingWaiting.waiters.push(waiter);
      return { promise: waiter.promise };
    }

    const waiter = createWaiter();
    session.waiting.set(seq, {
      event,
      payloadHash,
      waiters: [waiter],
    });

    await drainSession(session, processor, gapTimeoutMs);
    return { promise: waiter.promise };
  });

  if (registration.immediate) {
    return registration.immediate;
  }

  const requestTimeoutMs = opts?.requestTimeoutMs;
  if (typeof requestTimeoutMs === 'number' && requestTimeoutMs > 0) {
    let timer = null;
    try {
      return await Promise.race([
        registration.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`Sequencing request timed out for seq ${seq}`);
            err.code = 'SEQUENCING_TIMEOUT';
            reject(err);
          }, requestTimeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  return registration.promise;
}
