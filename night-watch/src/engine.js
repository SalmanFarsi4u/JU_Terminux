/**
 * Deterministic Rule Engine for NIGHT WATCH.
 * Strictly follows Night_Watch_Rule_Language.pdf (§1.1–1.5) and Problem Statement (§8.2).
 * Purely read-only with respect to session state.
 */

import { computeFacts, isReportableFactKeyword, resolveFact } from './features.js';

const DECISION_PRECEDENCE = {
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
};

/**
 * Compare two strings in ascending Unicode code-point order.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodePoints(a, b) {
  if (a === b) return 0;
  const iterA = a[Symbol.iterator]();
  const iterB = b[Symbol.iterator]();
  while (true) {
    const nextA = iterA.next();
    const nextB = iterB.next();
    if (nextA.done && nextB.done) return 0;
    if (nextA.done) return -1;
    if (nextB.done) return 1;
    const cpA = nextA.value.codePointAt(0);
    const cpB = nextB.value.codePointAt(0);
    if (cpA !== cpB) return cpA - cpB;
  }
}

/**
 * Walk a condition AST and collect all referenced reportable fact/feature keywords.
 * @param {object} node
 * @param {Set<string>} out
 */
function collectConditionFacts(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.all)) {
    for (const child of node.all) collectConditionFacts(child, out);
    return;
  }
  if (Array.isArray(node.any)) {
    for (const child of node.any) collectConditionFacts(child, out);
    return;
  }
  if (node.not !== undefined) {
    collectConditionFacts(node.not, out);
    return;
  }
  if (typeof node.fact === 'string' && isReportableFactKeyword(node.fact)) {
    out.add(node.fact);
  }
}

/**
 * Collect unique reportable fact/feature keywords across all enabled rules.
 * @param {object} compiledRuleset
 * @returns {string[]}
 */
export function collectRequiredFacts(compiledRuleset) {
  const seen = new Set();
  const rules = compiledRuleset?.rules || [];
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    collectConditionFacts(rule.when, seen);
  }
  return [...seen];
}

/**
 * Check if a value is a valid JSON primitive (string, finite number, or boolean).
 * @param {unknown} v
 * @returns {boolean}
 */
function isPresentPrimitive(v) {
  return (
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v))
  );
}

/**
 * Evaluate a single leaf condition with strict Rule Language §1.4 semantics.
 * @param {unknown} factVal
 * @param {string} op
 * @param {unknown} value
 * @returns {boolean}
 */
function evaluateOperator(factVal, op, value) {
  if (op === 'is_missing') {
    return factVal === undefined || factVal === null;
  }

  // Every other operator returns false when the fact is missing or null.
  if (factVal === undefined || factVal === null || !isPresentPrimitive(factVal)) {
    return false;
  }

  switch (op) {
    case 'eq':
      return isPresentPrimitive(value) && typeof factVal === typeof value && factVal === value;

    case 'neq':
      return isPresentPrimitive(value) && typeof factVal === typeof value && factVal !== value;

    case 'gt':
      return typeof factVal === 'number' && typeof value === 'number' && Number.isFinite(value) && factVal > value;

    case 'gte':
      return typeof factVal === 'number' && typeof value === 'number' && Number.isFinite(value) && factVal >= value;

    case 'lt':
      return typeof factVal === 'number' && typeof value === 'number' && Number.isFinite(value) && factVal < value;

    case 'lte':
      return typeof factVal === 'number' && typeof value === 'number' && Number.isFinite(value) && factVal <= value;

    case 'in':
      if (!Array.isArray(value)) return false;
      return value.some((el) => typeof el === typeof factVal && el === factVal);

    case 'not_in':
      if (!Array.isArray(value)) return false;
      return !value.some((el) => typeof el === typeof factVal && el === factVal);

    case 'contains_any': {
      if (typeof factVal !== 'string' || !Array.isArray(value)) return false;
      const hay = factVal.normalize('NFC').toLowerCase();
      return value.some((el) => typeof el === 'string' && hay.includes(el.normalize('NFC').toLowerCase()));
    }

    default:
      return false;
  }
}

/**
 * Evaluate a condition AST node to a strict boolean.
 * @param {object} condition
 * @param {(keyword: string) => unknown} getFactValue
 * @returns {boolean}
 */
export function evaluateCondition(condition, getFactValue) {
  if (!condition || typeof condition !== 'object') return false;

  if (Array.isArray(condition.all)) {
    for (const child of condition.all) {
      if (!evaluateCondition(child, getFactValue)) return false;
    }
    return true;
  }

  if (Array.isArray(condition.any)) {
    for (const child of condition.any) {
      if (evaluateCondition(child, getFactValue)) return true;
    }
    return false;
  }

  if (condition.not !== undefined) {
    return !evaluateCondition(condition.not, getFactValue);
  }

  if (typeof condition.fact === 'string' && typeof condition.op === 'string') {
    const factVal = getFactValue(condition.fact);
    return evaluateOperator(factVal, condition.op, condition.value);
  }

  return false;
}

/**
 * Aggregate decision and reason codes when one or more rules match.
 *
 * AMBIGUITY ISOLATION:
 * The official specification defines unambiguous single-rule outcomes, but does not
 * explicitly state how conflicting `then.decision` values or duplicate/`NONE`
 * `then.reason` values combine when multiple rules match with `stop: false`.
 * Policy isolated here for easy adjustment after organizer clarification:
 * - Decision: most restrictive precedence (`DECLINE` > `HOLD` > `APPROVE`).
 * - Reason codes: ordered unique non-`NONE` reasons, or `["NONE"]` if none.
 *
 * @param {Array<{ then: { decision: string, reason: string, freeze?: boolean } }>} matchedRules
 * @returns {{ decision: string, reason_codes: string[] }}
 */
export function resolveMatchedOutcomes(matchedRules) {
  if (matchedRules.length === 1) {
    const { decision, reason } = matchedRules[0].then;
    return {
      decision,
      reason_codes: [reason ?? 'NONE'],
    };
  }

  let finalDecision = matchedRules[0].then.decision;
  const reasons = [];
  const seenReasons = new Set();

  for (const rule of matchedRules) {
    const { decision, reason } = rule.then;
    if ((DECISION_PRECEDENCE[decision] || 0) > (DECISION_PRECEDENCE[finalDecision] || 0)) {
      finalDecision = decision;
    }
    if (reason && reason !== 'NONE' && !seenReasons.has(reason)) {
      seenReasons.add(reason);
      reasons.push(reason);
    }
  }

  return {
    decision: finalDecision,
    reason_codes: reasons.length > 0 ? reasons : ['NONE'],
  };
}

/**
 * Evaluate the live compiled ruleset against an event and session.
 * @param {object} compiledRuleset
 * @param {object} event
 * @param {object} session
 * @returns {{
 *   decision: string,
 *   reason_codes: string[],
 *   matched_rules: string[],
 *   freeze: boolean,
 *   facts: Record<string, string | number | boolean | null>
 * }}
 */
export function evaluateRules(compiledRuleset, event, session) {
  const enabledRules = (compiledRuleset?.rules || [])
    .filter((r) => r && r.enabled === true)
    .sort((a, b) => {
      const pDiff = (a.priority ?? 0) - (b.priority ?? 0);
      if (pDiff !== 0) return pDiff;
      return compareCodePoints(String(a.id ?? ''), String(b.id ?? ''));
    });

  const requiredFactNames = collectRequiredFacts({ rules: enabledRules });
  const facts = computeFacts(requiredFactNames, event, session);

  const getFactValue = (keyword) => {
    if (Object.prototype.hasOwnProperty.call(facts, keyword)) {
      return facts[keyword];
    }
    return resolveFact(keyword, event, session);
  };

  const matchedRuleObjs = [];
  const matchedRuleIds = [];

  for (const rule of enabledRules) {
    if (evaluateCondition(rule.when, getFactValue)) {
      matchedRuleObjs.push(rule);
      matchedRuleIds.push(rule.id);
      if (rule.stop === true) {
        break;
      }
    }
  }

  if (matchedRuleObjs.length === 0) {
    const def = compiledRuleset?.default || { decision: 'APPROVE', reason: 'NONE' };
    return {
      decision: def.decision || 'APPROVE',
      reason_codes: [def.reason || 'NONE'],
      matched_rules: [],
      freeze: false,
      facts,
    };
  }

  const { decision, reason_codes } = resolveMatchedOutcomes(matchedRuleObjs);
  const freeze =
    decision === 'DECLINE' &&
    matchedRuleObjs.some((r) => r.then?.decision === 'DECLINE' && r.then?.freeze === true);

  return {
    decision,
    reason_codes,
    matched_rules: matchedRuleIds,
    freeze,
    facts,
  };
}
