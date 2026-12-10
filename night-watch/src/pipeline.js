/**
 * Banking Transaction Pipeline for NIGHT WATCH.
 * Strictly follows Night_Watch_Problem_Statement.pdf (§8, §10) and Member 2's session contract.
 * Canonical session properties: accounts, ruleset, holds, holdsByHour, fraudPayees, history, processedBySeq.
 * Canonical account fields: { account_id, customer_id, balance, available, frozen }.
 * Never mutates sequencing-owned fields (nextSeq, waiting, responses, skipped, queue, gapTimer).
 */

import { evaluateRules } from './engine.js';
import {
  getDhakaHourKey,
  getEventTsMs,
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
} from './features.js';

const ACK_BODY = Object.freeze({
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
});

/**
 * Get canonical spendable balance from an account record.
 * @param {object} account
 * @returns {number}
 */
function getAccountAvailable(account) {
  if (typeof account.available === 'number') return account.available;
  if (typeof account.availableBalance === 'number') return account.availableBalance;
  return typeof account.balance === 'number' ? account.balance : 0;
}

/**
 * Credit both available and ledger balance on an account.
 * @param {object} account
 * @param {number} amount
 */
function creditSettled(account, amount) {
  account.available = getAccountAvailable(account) + amount;
  if (typeof account.balance === 'number') {
    account.balance += amount;
  }
}

/**
 * Debit both available and ledger balance on an account.
 * @param {object} account
 * @param {number} amount
 */
function debitSettled(account, amount) {
  account.available = getAccountAvailable(account) - amount;
  if (typeof account.balance === 'number') {
    account.balance -= amount;
  }
}

/**
 * Reserve amount from available balance (ledger balance unchanged until capture).
 * @param {object} account
 * @param {number} amount
 */
function reserveHold(account, amount) {
  account.available = getAccountAvailable(account) - amount;
}

/**
 * Initialize banking ledger structures on a session from SESSION_START config.
 * Preserves existing session.config and Member 2 pre-initialized structures.
 * @param {object} session
 * @param {object} config
 * @param {object} [compiledRuleset]
 */
export function initSessionLedger(session, config, compiledRuleset) {
  if (!session.config && config) {
    session.config = {
      night_start: config.night_start,
      night_end: config.night_end,
      hold_capacity_per_hour: config.hold_capacity_per_hour,
      gap_timeout_ms: config.gap_timeout_ms,
    };
  }
  if (!session.accounts) session.accounts = new Map();
  if (!session.holds) session.holds = new Map();
  if (!session.holdsByHour) session.holdsByHour = new Map();
  if (!session.fraudPayees) session.fraudPayees = new Set();
  if (!session.history) session.history = [];
  if (!session.processedBySeq) session.processedBySeq = new Map();

  if (config && Array.isArray(config.accounts) && session.accounts.size === 0) {
    for (const acc of config.accounts) {
      session.accounts.set(acc.account_id, {
        account_id: acc.account_id,
        customer_id: acc.customer_id,
        balance: acc.balance,
        available: acc.balance,
        frozen: false,
      });
    }
  }

  if (compiledRuleset) {
    session.ruleset = compiledRuleset;
  } else if (!session.ruleset) {
    const def = config?.rules?.default || { decision: 'APPROVE', reason: 'NONE' };
    session.ruleset = {
      version: config?.rules?.version || 'unknown',
      default: def,
      rules: [],
    };
  }
}

/**
 * Record a processed event in session.history and session.processedBySeq exactly once.
 * Preserves all original event fields as required by features.js.
 * @param {object} session
 * @param {object} event
 * @param {object} body
 */
function recordProcessed(session, event, body) {
  if (session.processedBySeq.has(event.seq)) {
    return;
  }
  const tsMs = getEventTsMs(event);
  session.history.push({ ...event, _tsMs: tsMs });
  session.processedBySeq.set(event.seq, {
    event,
    decision: body.decision,
    reason_codes: body.reason_codes,
    matched_rules: body.matched_rules,
    actions: body.actions,
  });
}

/**
 * Build a faithful human-readable explanation for money events.
 * @param {object} params
 * @returns {string}
 */
function buildExplanation({ decision, matched_rules, reason_codes, facts }) {
  const reasonsStr = reason_codes.join(', ');
  if (matched_rules.length > 0) {
    const factPairs = facts
      ? Object.entries(facts)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')
      : '';
    return factPairs
      ? `${decision} by ${matched_rules.join(', ')} (${reasonsStr}); facts: ${factPairs}.`
      : `${decision} by ${matched_rules.join(', ')} (${reasonsStr}).`;
  }
  return `${decision} (${reasonsStr}).`;
}

/**
 * Apply ANALYST_VERDICT side effects (hold release/capture, INTERNAL credit, fraudPayees).
 * @param {object} session
 * @param {object} event
 */
function handleAnalystVerdict(session, event) {
  const ref = session.processedBySeq.get(event.ref_seq);
  if (!ref) return;

  if (
    ref.event.type === 'TRANSFER' &&
    event.verdict === 'FRAUD' &&
    ref.event.counterparty?.account_id
  ) {
    session.fraudPayees.add(ref.event.counterparty.account_id);
  }

  const hold = session.holds.get(event.ref_seq);
  if (!hold || hold.status !== 'OPEN') return;

  const sender = session.accounts.get(hold.accountId);
  if (event.verdict === 'FRAUD') {
    if (sender) {
      sender.available = getAccountAvailable(sender) + hold.amount;
    }
    hold.status = 'RELEASED';
  } else if (event.verdict === 'LEGIT') {
    if (sender && typeof sender.balance === 'number') {
      sender.balance -= hold.amount;
    }
    hold.status = 'CAPTURED';
    if (
      hold.type === 'TRANSFER' &&
      hold.rail === 'INTERNAL' &&
      hold.counterpartyAccountId
    ) {
      const receiver = session.accounts.get(hold.counterpartyAccountId);
      if (receiver) {
        creditSettled(receiver, hold.amount);
      }
    }
  }
}

/**
 * Process a single validated, sequenced, non-duplicate event against session state.
 * Returns { status, body }.
 * @param {object} session
 * @param {object} event
 * @returns {{ status: number, body: object }}
 */
export function processEvent(session, event) {
  if (!session.fraudPayees) session.fraudPayees = new Set();
  if (!session.holds) session.holds = new Map();
  if (!session.holdsByHour) session.holdsByHour = new Map();
  if (!session.history) session.history = [];
  if (!session.processedBySeq) session.processedBySeq = new Map();

  if (event._compilationFailed) {
    if (event.type === 'SESSION_START') {
      // Rule Language §1.8: night exists with config & accounts, empty rules, valid default.
      initSessionLedger(session, event.config, {
        version: event.config?.rules?.version || 'unknown',
        default: event.config?.rules?.default || { decision: 'APPROVE', reason: 'NONE' },
        rules: [],
      });
    }
    // On RULES_UPDATE failure, previous session.ruleset remains in force.
    return {
      status: 422,
      body: { error: 'COMPILATION_FAILED' },
    };
  }

  // Non-money events
  if (!MONEY_IN_TYPES.has(event.type) && !MONEY_OUT_TYPES.has(event.type)) {
    if (event.type === 'SESSION_START') {
      initSessionLedger(session, event.config, event._compiledRuleset || session.ruleset);
    } else if (event.type === 'RULES_UPDATE' && event._compiledRuleset) {
      session.ruleset = event._compiledRuleset;
    } else if (event.type === 'ANALYST_VERDICT') {
      handleAnalystVerdict(session, event);
    }

    const body = { ...ACK_BODY };
    recordProcessed(session, event, body);
    return { status: 200, body };
  }

  const account = session.accounts?.get(event.account_id);
  if (!account) {
    return { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } };
  }

  // Step 1: Money coming in (always credited, even into a frozen account; no rules)
  if (MONEY_IN_TYPES.has(event.type)) {
    creditSettled(account, event.amount);
    const body = {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: getAccountAvailable(account),
      explanation: `APPROVE (${event.type} credit of ${event.amount}).`,
    };
    recordProcessed(session, event, body);
    return { status: 200, body };
  }

  // Step 2: Frozen account
  if (account.frozen) {
    const body = {
      decision: 'DECLINE',
      reason_codes: ['ACCOUNT_FROZEN'],
      matched_rules: [],
      actions: [],
      balance_after: getAccountAvailable(account),
      explanation: 'DECLINE (ACCOUNT_FROZEN).',
    };
    recordProcessed(session, event, body);
    return { status: 200, body };
  }

  // Step 3: Funds
  if (getAccountAvailable(account) < event.amount) {
    const body = {
      decision: 'DECLINE',
      reason_codes: ['INSUFFICIENT_FUNDS'],
      matched_rules: [],
      actions: [],
      balance_after: getAccountAvailable(account),
      explanation: 'DECLINE (INSUFFICIENT_FUNDS).',
    };
    recordProcessed(session, event, body);
    return { status: 200, body };
  }

  // Step 4: Rule engine
  const activeRuleset = session.ruleset ?? session.activeRuleset;
  const engineResult = evaluateRules(activeRuleset, event, session);
  let decision = engineResult.decision;
  let reason_codes = engineResult.reason_codes;
  const matched_rules = engineResult.matched_rules;
  const facts = engineResult.facts;

  // Step 5: Hold capacity (per Dhaka clock hour)
  if (decision === 'HOLD') {
    const hourKey = getDhakaHourKey(getEventTsMs(event));
    const used = session.holdsByHour.get(hourKey) ?? 0;
    const capacity = session.config?.hold_capacity_per_hour ?? 0;
    if (used >= capacity) {
      decision = 'APPROVE';
      reason_codes = ['HOLD_CAPACITY_EXCEEDED'];
    } else {
      session.holdsByHour.set(hourKey, used + 1);
    }
  }

  // Step 6: Freeze
  let actions = [];
  if (decision === 'DECLINE' && engineResult.freeze) {
    actions = [{ type: 'FREEZE', account_id: event.account_id }];
    account.frozen = true;
  }

  // Step 7: Apply and store
  if (decision === 'APPROVE') {
    debitSettled(account, event.amount);
    if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
      const receiver = session.accounts.get(event.counterparty?.account_id);
      if (receiver) {
        creditSettled(receiver, event.amount);
      }
    }
  } else if (decision === 'HOLD') {
    reserveHold(account, event.amount);
    session.holds.set(event.seq, {
      seq: event.seq,
      accountId: event.account_id,
      amount: event.amount,
      type: event.type,
      rail: event.rail ?? null,
      counterpartyAccountId: event.counterparty?.account_id ?? null,
      status: 'OPEN',
    });
  }

  const body = {
    decision,
    reason_codes,
    matched_rules,
    actions,
    balance_after: getAccountAvailable(account),
    facts,
    explanation: buildExplanation({ decision, matched_rules, reason_codes, facts }),
  };

  recordProcessed(session, event, body);
  return { status: 200, body };
}
