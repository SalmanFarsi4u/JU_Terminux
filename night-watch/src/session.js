// Per-session state and per-account state (balances, holds, freezes, history).
// No banking decisions or rule evaluation belong in this module.

const DEFAULT_SESSION_EXPIRY_MS = 2 * 60 * 60 * 1000; // ~2 hours after SESSION_END

/** Central registry of active sessions keyed by session_id. */
const sessions = new Map();

/**
 * Create and register an isolated session from a SESSION_START event.
 * Rejects duplicate session creation.
 *
 * Note: `nextSeq` starts at 1 so that SESSION_START (seq 1) can be submitted
 * through `sequencing.js`, stored in `responses` for duplicate/mismatch checks,
 * and advance `nextSeq` to 2.
 *
 * @param {object} startEvent - Validated SESSION_START event.
 * @returns {object} Newly created session state object.
 */
export function createSession(startEvent) {
  if (!startEvent || typeof startEvent !== 'object') {
    throw new Error('SESSION_START event must be an object');
  }

  const sessionId = startEvent.session_id;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('SESSION_START requires a non-empty string session_id');
  }

  if (sessions.has(sessionId)) {
    const err = new Error(`Session already exists: ${sessionId}`);
    err.code = 'DUPLICATE_SESSION';
    throw err;
  }

  const rawConfig = startEvent.config;
  if (!rawConfig || typeof rawConfig !== 'object') {
    throw new Error('SESSION_START requires a config object');
  }

  const config = structuredClone(rawConfig);
  const accounts = new Map();

  if (Array.isArray(config.accounts)) {
    for (const acc of config.accounts) {
      if (!acc || typeof acc.account_id !== 'string') continue;
      accounts.set(acc.account_id, {
        account_id: acc.account_id,
        customer_id: acc.customer_id,
        customerId: acc.customer_id,
        balance: acc.balance,
        available: acc.balance,
        frozen: false,
      });
    }
  }

  const initialRules = config.rules ?? {};
  const ruleset = {
    version: initialRules.version ?? null,
    default: structuredClone(
      initialRules.default ?? { decision: 'APPROVE', reason: 'NONE' }
    ),
    rules: Array.isArray(initialRules.rules)
      ? structuredClone(initialRules.rules)
      : [],
    factNames: new Set(),
  };

  const session = {
    sessionId,
    session_id: sessionId,
    config,
    accounts,
    nextSeq: 1,
    waiting: new Map(),
    gapTimer: null,
    expiryTimer: null,
    responses: new Map(),
    skipped: new Set(),
    history: [],
    holds: new Map(),
    holdsByHour: new Map(),
    fraudPayees: new Set(),
    benAdds: new Map(),
    ruleset,
    queue: Promise.resolve(),
    ended: false,
    endedAt: null,
  };

  sessions.set(sessionId, session);
  return session;
}

/**
 * Retrieve an existing session by session_id.
 *
 * @param {string} sessionId
 * @returns {object|null}
 */
export function getSession(sessionId) {
  return sessions.get(sessionId) ?? null;
}

/**
 * Check whether a session exists for the given session_id.
 *
 * @param {string} sessionId
 * @returns {boolean}
 */
export function hasSession(sessionId) {
  return sessions.has(sessionId);
}

/**
 * Remove a session and clean up any active timers.
 *
 * @param {string} sessionId
 * @returns {boolean} True if a session was removed.
 */
export function removeSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return false;

  if (session.gapTimer !== null) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }

  if (session.expiryTimer !== null) {
    clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
  }

  if (session.waiting.size > 0) {
    const removalError = new Error(`Session removed: ${sessionId}`);
    removalError.code = 'SESSION_REMOVED';
    for (const entry of session.waiting.values()) {
      for (const waiter of entry.waiters) {
        waiter.reject(removalError);
      }
    }
    session.waiting.clear();
  }

  return sessions.delete(sessionId);
}

/**
 * Schedule automatic cleanup of a session after SESSION_END.
 * Uses `.unref()` so the timer never prevents process shutdown.
 *
 * @param {object} session
 * @param {number} [ttlMs]
 */
export function scheduleSessionExpiry(session, ttlMs = DEFAULT_SESSION_EXPIRY_MS) {
  if (!session) return;
  session.ended = true;
  session.endedAt = Date.now();

  if (session.expiryTimer !== null) {
    clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
  }

  if (typeof ttlMs !== 'number' || ttlMs <= 0) return;

  const timer = setTimeout(() => {
    removeSession(session.sessionId);
  }, ttlMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  session.expiryTimer = timer;
}

/**
 * Check whether an account_id exists in the session's config.accounts.
 * Used by the API layer for UNKNOWN_ACCOUNT validation.
 *
 * @param {object} session
 * @param {string} accountId
 * @returns {boolean}
 */
export function hasAccount(session, accountId) {
  return session.accounts.has(accountId);
}

/**
 * Retrieve an account record from a session.
 *
 * @param {object} session
 * @param {string} accountId
 * @returns {object|null}
 */
export function getAccount(session, accountId) {
  return session.accounts.get(accountId) ?? null;
}

/**
 * Adjust an account's available balance synchronously by `delta`.
 *
 * @param {object} session
 * @param {string} accountId
 * @param {number} delta
 * @returns {number} Updated available balance.
 */
export function updateAccountBalance(session, accountId, delta) {
  const account = session.accounts.get(accountId);
  if (!account) {
    throw new Error(`Unknown account ${accountId} in session ${session.sessionId}`);
  }
  account.available += delta;
  account.balance = account.available;
  return account.available;
}

/**
 * Permanently freeze an account for the remainder of the session.
 *
 * @param {object} session
 * @param {string} accountId
 */
export function freezeAccount(session, accountId) {
  const account = session.accounts.get(accountId);
  if (!account) {
    throw new Error(`Unknown account ${accountId} in session ${session.sessionId}`);
  }
  account.frozen = true;
}

/**
 * Get the session's active ruleset.
 *
 * @param {object} session
 * @returns {object}
 */
export function getRuleset(session) {
  return session.ruleset;
}

/**
 * Replace the session's active ruleset.
 *
 * @param {object} session
 * @param {object} ruleset
 */
export function setRuleset(session, ruleset) {
  session.ruleset = {
    version: ruleset?.version ?? null,
    default: structuredClone(
      ruleset?.default ?? { decision: 'APPROVE', reason: 'NONE' }
    ),
    rules: Array.isArray(ruleset?.rules) ? structuredClone(ruleset.rules) : [],
    factNames:
      ruleset?.factNames instanceof Set
        ? new Set(ruleset.factNames)
        : new Set(Array.isArray(ruleset?.factNames) ? ruleset.factNames : []),
  };
}

/**
 * Append a processed, non-duplicate event record to session history.
 *
 * @param {object} session
 * @param {object} entry - e.g. { seq, type, tsEpoch, ev }
 */
export function appendHistory(session, entry) {
  session.history.push(entry);
}

/**
 * Retrieve a hold record by its originating event sequence number.
 *
 * @param {object} session
 * @param {number} seq
 * @returns {object|null}
 */
export function getHold(session, seq) {
  return session.holds.get(seq) ?? null;
}

/**
 * Store or update a hold record keyed by its originating event sequence number.
 *
 * @param {object} session
 * @param {number} seq
 * @param {object} hold
 */
export function setHold(session, seq, hold) {
  session.holds.set(seq, hold);
}

/**
 * Get the number of final HOLDs recorded in a Dhaka clock hour bucket.
 *
 * @param {object} session
 * @param {number} hourBucket
 * @returns {number}
 */
export function getHoldCount(session, hourBucket) {
  return session.holdsByHour.get(hourBucket) ?? 0;
}

/**
 * Increment the final HOLD count for a Dhaka clock hour bucket.
 *
 * @param {object} session
 * @param {number} hourBucket
 * @returns {number} Updated count.
 */
export function incrementHoldCount(session, hourBucket) {
  const next = getHoldCount(session, hourBucket) + 1;
  session.holdsByHour.set(hourBucket, next);
  return next;
}

/**
 * Mark a payee account_id as confirmed fraud for the rest of the session.
 *
 * @param {object} session
 * @param {string} payeeAccountId
 */
export function markFraudPayee(session, payeeAccountId) {
  session.fraudPayees.add(payeeAccountId);
}

/**
 * Check whether a payee account_id has been marked as confirmed fraud.
 *
 * @param {object} session
 * @param {string} payeeAccountId
 * @returns {boolean}
 */
export function isFraudPayee(session, payeeAccountId) {
  return session.fraudPayees.has(payeeAccountId);
}

/**
 * Record the latest BENEFICIARY_ADD timestamp (epoch seconds) for a customer + payee pair.
 *
 * @param {object} session
 * @param {string} customerId
 * @param {string} payeeAccountId
 * @param {number} tsEpoch
 */
export function recordBeneficiaryAdd(session, customerId, payeeAccountId, tsEpoch) {
  session.benAdds.set(`${customerId}|${payeeAccountId}`, tsEpoch);
}

/**
 * Retrieve the latest BENEFICIARY_ADD timestamp (epoch seconds) for a customer + payee pair.
 *
 * @param {object} session
 * @param {string} customerId
 * @param {string} payeeAccountId
 * @returns {number|null}
 */
export function getBeneficiaryAddTs(session, customerId, payeeAccountId) {
  const ts = session.benAdds.get(`${customerId}|${payeeAccountId}`);
  return ts === undefined ? null : ts;
}
