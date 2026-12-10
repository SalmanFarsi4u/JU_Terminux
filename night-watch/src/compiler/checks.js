// Compiled ruleset validation: verifies compiler output against the Rule Language specification.
import { extractOutcome } from './outcome.js';

export const MAX_CONDITION_DEPTH = 5;

export const ALLOWED_EVENT_TYPES = new Set([
  'LOGIN',
  'DEVICE_CHANGE',
  'SIM_SWAP',
  'PASSWORD_RESET',
  'BENEFICIARY_ADD',
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
  'SALARY_CREDIT',
  'REMITTANCE_IN',
  'ANALYST_VERDICT'
]);

export const EVENT_FIELDS = new Set([
  'event.type',
  'event.amount',
  'event.account_id',
  'event.customer.id',
  'event.customer.segment',
  'event.customer.age_band',
  'event.customer.account_age_days',
  'event.customer.last_active_days',
  'event.customer.avg_monthly_out',
  'event.customer.home_geo',
  'event.geo',
  'event.device_id',
  'event.rail',
  'event.memo',
  'event.counterparty.account_id',
  'event.counterparty.bank',
  'event.counterparty.name',
  'event.counterparty.first_seen',
  'event.agent_id',
  'event.card_id',
  'event.merchant.id',
  'event.merchant.category',
  'event.merchant.country',
  'event.entry_mode',
  'event.biller_category',
  'event.source',
  'event.source_country',
  'event.success',
  'event.old_device_id',
  'event.new_device_id',
  'event.method',
  'event.beneficiary.account_id',
  'event.beneficiary.bank',
  'event.beneficiary.name',
  'event.ref_seq',
  'event.verdict'
]);

export const BUILTIN_FACTS = new Set([
  'account.balance',
  'txn.hour',
  'txn.geo_is_home',
  'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new',
  'counterparty.first_seen_days',
  'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add'
]);

export const FEATURE_FACTS = new Set([
  'f.agents_90m',
  'f.bills_20m',
  'f.card_30m',
  'f.card_cnt_5m',
  'f.card_count_10m',
  'f.card_max_120m',
  'f.card_max_30m',
  'f.card_txn_15m',
  'f.cash_count_60m',
  'f.cash_max_45m',
  'f.cashouts_10m',
  'f.cp_senders_30m',
  'f.cust_amt_60m',
  'f.dev_big_60m',
  'f.dev_fail_30m',
  'f.dev_people_60m',
  'f.devices_60m',
  'f.failed_25m',
  'f.failed_logins_20m',
  'f.failed_logins_30m',
  'f.failed_logins_45m',
  'f.failed_logins_60m',
  'f.last_memo',
  'f.last_out_memo',
  'f.last_reset_method',
  'f.mins_since_device_change',
  'f.mins_since_fail',
  'f.mins_since_login',
  'f.mins_since_out',
  'f.mins_since_reset',
  'f.mins_since_sim_swap',
  'f.new_device',
  'f.out_cnt_60m',
  'f.out_count_10m',
  'f.out_count_15m',
  'f.out_count_20m',
  'f.out_count_25m',
  'f.out_count_30m',
  'f.out_new_sum_90m',
  'f.out_sum_30m_inc',
  'f.out_sum_15m',
  'f.out_sum_30m',
  'f.out_sum_60m',
  'f.out_sum_90m',
  'f.payers_60m',
  'f.senders_15m',
  'f.senders_to_cp_60m',
  'f.small_card_10m',
  'f.tr_max_60m'
]);

export const ALLOWED_OPERATORS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains_any',
  'is_missing'
]);

export const ALLOWED_DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);

export const ALLOWED_REASONS = new Set([
  'ACCOUNT_TAKEOVER',
  'MULE_ACTIVITY',
  'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING',
  'DORMANT_REACTIVATION',
  'NONE'
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonPrimitive(value) {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

export function isAllowedFact(fact) {
  if (typeof fact !== 'string' || fact.length === 0) {
    return false;
  }
  if (EVENT_FIELDS.has(fact) || BUILTIN_FACTS.has(fact) || FEATURE_FACTS.has(fact)) {
    return true;
  }
  // Rule Language §1.2, §1.5, §1.6: rules may mention out-of-table concepts;
  // compiler represents them with `unknown.<slug>` so they evaluate as missing.
  if (fact.startsWith('unknown.') && fact.length > 'unknown.'.length && !/\s/.test(fact)) {
    return true;
  }
  return false;
}

function checkLeaf(node, errors, state) {
  const keys = Object.keys(node);
  for (const key of keys) {
    if (key !== 'fact' && key !== 'op' && key !== 'value') {
      errors.push(`Unexpected key "${key}" in leaf condition`);
    }
  }

  if (typeof node.fact !== 'string' || !isAllowedFact(node.fact)) {
    errors.push(`Invalid or unknown fact "${String(node.fact)}"`);
  } else if (node.fact.startsWith('unknown.')) {
    state.hasUnknownFact = true;
  }

  if (typeof node.op !== 'string' || !ALLOWED_OPERATORS.has(node.op)) {
    errors.push(`Invalid operator "${String(node.op)}"`);
    return;
  }

  if (node.op === 'is_missing') {
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(node, 'value')) {
    errors.push(`Missing "value" for operator "${node.op}"`);
    return;
  }

  const val = node.value;

  if (node.op === 'gt' || node.op === 'gte' || node.op === 'lt' || node.op === 'lte') {
    if (!Number.isInteger(val)) {
      errors.push(`Operator "${node.op}" requires an integer value, got ${typeof val}`);
    }
    return;
  }

  if (node.op === 'in' || node.op === 'not_in') {
    if (!Array.isArray(val)) {
      errors.push(`Operator "${node.op}" requires an array value`);
      return;
    }
    for (let i = 0; i < val.length; i += 1) {
      if (!isJsonPrimitive(val[i])) {
        errors.push(`Operator "${node.op}" element at index ${i} must be a JSON primitive`);
      } else if (typeof val[i] === 'string') {
        state.stringValues.add(val[i]);
      }
    }
    return;
  }

  if (node.op === 'contains_any') {
    if (!Array.isArray(val)) {
      errors.push('Operator "contains_any" requires an array of strings');
      return;
    }
    for (let i = 0; i < val.length; i += 1) {
      if (typeof val[i] !== 'string') {
        errors.push(`Operator "contains_any" element at index ${i} must be a string`);
      } else {
        state.stringValues.add(val[i]);
      }
    }
    return;
  }

  // eq, neq
  if (!isJsonPrimitive(val)) {
    errors.push(`Operator "${node.op}" requires a JSON primitive value`);
  } else if (typeof val === 'string') {
    state.stringValues.add(val);
  }
}

function checkCondition(node, depth, errors, state) {
  if (depth > MAX_CONDITION_DEPTH) {
    errors.push(`Condition nesting depth exceeds maximum of ${MAX_CONDITION_DEPTH}`);
    return;
  }
  if (!isPlainObject(node)) {
    errors.push('Condition must be a JSON object');
    return;
  }

  const keys = Object.keys(node);
  if (Object.prototype.hasOwnProperty.call(node, 'all')) {
    if (keys.length !== 1) {
      errors.push('"all" condition cannot have sibling keys');
    }
    if (!Array.isArray(node.all)) {
      errors.push('"all" must be an array of conditions');
      return;
    }
    for (const child of node.all) {
      checkCondition(child, depth + 1, errors, state);
    }
    return;
  }

  if (Object.prototype.hasOwnProperty.call(node, 'any')) {
    if (keys.length !== 1) {
      errors.push('"any" condition cannot have sibling keys');
    }
    if (!Array.isArray(node.any)) {
      errors.push('"any" must be an array of conditions');
      return;
    }
    for (const child of node.any) {
      checkCondition(child, depth + 1, errors, state);
    }
    return;
  }

  if (Object.prototype.hasOwnProperty.call(node, 'not')) {
    if (keys.length !== 1) {
      errors.push('"not" condition cannot have sibling keys');
    }
    checkCondition(node.not, depth + 1, errors, state);
    return;
  }

  if (Object.prototype.hasOwnProperty.call(node, 'fact') || Object.prototype.hasOwnProperty.call(node, 'op')) {
    checkLeaf(node, errors, state);
    return;
  }

  errors.push('Condition object must be one of {fact, op, value}, {all}, {any}, or {not}');
}

function extractQuotedStrings(text) {
  if (typeof text !== 'string') {
    return [];
  }
  const results = [];
  const regex = /"((?:[^"\\]|\\.)*)"/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    results.push(match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  }
  return results;
}

/**
 * Collects all built-in facts and f.* features referenced in a condition tree.
 * Excludes event.* fields and unknown.* placeholders (Problem Statement §8.2).
 */
export function collectFactNames(condition, target = new Set()) {
  if (!isPlainObject(condition)) {
    return target;
  }
  if (Array.isArray(condition.all)) {
    for (const child of condition.all) {
      collectFactNames(child, target);
    }
    return target;
  }
  if (Array.isArray(condition.any)) {
    for (const child of condition.any) {
      collectFactNames(child, target);
    }
    return target;
  }
  if (condition.not) {
    collectFactNames(condition.not, target);
    return target;
  }
  if (typeof condition.fact === 'string' && (BUILTIN_FACTS.has(condition.fact) || FEATURE_FACTS.has(condition.fact))) {
    target.add(condition.fact);
  }
  return target;
}

/**
 * Deterministically validates a compiled rule against the Rule Language specification
 * and the source rule's text/metadata. Returns an array of error messages (empty = valid).
 */
export function checkCompiledRule(sourceRule, compiledRule) {
  const errors = [];

  if (!isPlainObject(compiledRule)) {
    return ['Compiled rule must be a JSON object'];
  }

  if (typeof compiledRule.id !== 'string' || compiledRule.id.length === 0) {
    errors.push('Compiled rule "id" must be a non-empty string');
  } else if (sourceRule && typeof sourceRule.id === 'string' && compiledRule.id !== sourceRule.id) {
    errors.push(`Compiled rule "id" (${compiledRule.id}) does not match source rule id (${sourceRule.id})`);
  }

  if (!Object.prototype.hasOwnProperty.call(compiledRule, 'when')) {
    errors.push('Compiled rule missing "when" condition');
  }

  if (!isPlainObject(compiledRule.then)) {
    errors.push('Compiled rule "then" must be an object');
  } else {
    if (!ALLOWED_DECISIONS.has(compiledRule.then.decision)) {
      errors.push(`Invalid then.decision "${String(compiledRule.then.decision)}"`);
    }
    if (!ALLOWED_REASONS.has(compiledRule.then.reason)) {
      errors.push(`Invalid then.reason "${String(compiledRule.then.reason)}"`);
    }
    if (Object.prototype.hasOwnProperty.call(compiledRule.then, 'freeze')) {
      if (typeof compiledRule.then.freeze !== 'boolean') {
        errors.push('then.freeze must be a boolean when present');
      } else if (compiledRule.then.freeze === true && compiledRule.then.decision !== 'DECLINE') {
        errors.push('then.freeze may only be true on DECLINE rules');
      }
    }
  }

  if (typeof compiledRule.stop !== 'boolean') {
    errors.push('Compiled rule "stop" must be a boolean');
  }

  const state = {
    stringValues: new Set(),
    hasUnknownFact: false
  };

  if (Object.prototype.hasOwnProperty.call(compiledRule, 'when')) {
    checkCondition(compiledRule.when, 1, errors, state);
  }

  if (sourceRule && typeof sourceRule.text === 'string') {
    const expectedOutcome = extractOutcome(sourceRule.text);
    if (isPlainObject(compiledRule.then)) {
      if (expectedOutcome.decision && compiledRule.then.decision !== expectedOutcome.decision) {
        errors.push(
          `then.decision (${compiledRule.then.decision}) does not match rule text (${expectedOutcome.decision})`
        );
      }
      if (expectedOutcome.reason && compiledRule.then.reason !== expectedOutcome.reason) {
        errors.push(
          `then.reason (${compiledRule.then.reason}) does not match rule text (${expectedOutcome.reason})`
        );
      }
      const actualFreeze = compiledRule.then.freeze === true;
      if (expectedOutcome.decision === 'DECLINE' && actualFreeze !== expectedOutcome.freeze) {
        errors.push(
          `then.freeze (${actualFreeze}) does not match rule text (${expectedOutcome.freeze})`
        );
      }
    }
    if (expectedOutcome.stop !== null && compiledRule.stop !== expectedOutcome.stop) {
      errors.push(`stop (${compiledRule.stop}) does not match rule text (${expectedOutcome.stop})`);
    }

    if (!state.hasUnknownFact) {
      for (const quoted of extractQuotedStrings(sourceRule.text)) {
        if (!state.stringValues.has(quoted)) {
          errors.push(`Quoted literal "${quoted}" from rule text is missing from compiled condition values`);
        }
      }
    }
  }

  return errors;
}
