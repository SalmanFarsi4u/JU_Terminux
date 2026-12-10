// Compilation success/failure handling and outcome extraction from rule text.

const REASON_PATTERNS = [
  { code: 'ACCOUNT_TAKEOVER', re: /\b(?:as an )?account takeover\b/i },
  { code: 'MULE_ACTIVITY', re: /\b(?:as )?mule activity\b/i },
  { code: 'SOCIAL_ENGINEERING_SCAM', re: /\b(?:as a )?social engineering scam\b/i },
  { code: 'CARD_TESTING', re: /\b(?:as )?card testing\b/i },
  { code: 'DORMANT_REACTIVATION', re: /\b(?:as a )?dormant reactivation\b/i },
  { code: 'NONE', re: /\b(?:with )?no fraud reason\b/i }
];

/**
 * Extracts the official outcome fields (decision, reason, freeze, stop)
 * from a rule's natural-language English text per Rule Language §1.7 & §2.
 */
export function extractOutcome(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { decision: null, reason: null, freeze: false, stop: null };
  }

  const decisionMatches = new Set();
  for (const match of text.matchAll(/\b(approve|hold|decline)\s+it\b/gi)) {
    decisionMatches.add(match[1].toUpperCase());
  }
  const decision = decisionMatches.size === 1 ? [...decisionMatches][0] : null;

  const reasonMatches = new Set();
  for (const { code, re } of REASON_PATTERNS) {
    if (re.test(text)) {
      reasonMatches.add(code);
    }
  }
  const reason = reasonMatches.size === 1 ? [...reasonMatches][0] : null;

  const freeze = /\bfreeze the account\b/i.test(text);

  const hasStopTrue = /\b(?:don't|do not) check any further rules\b/i.test(text);
  const hasStopFalse = /\bkeep checking the rest\b/i.test(text);
  let stop = null;
  if (hasStopTrue && !hasStopFalse) {
    stop = true;
  } else if (hasStopFalse && !hasStopTrue) {
    stop = false;
  }

  return { decision, reason, freeze, stop };
}

/**
 * Applies the organizer's compilation result policy (Rule Language §1.8):
 * - Success: 200 ACK and the compiled ruleset.
 * - Failure: 422 COMPILATION_FAILED; on SESSION_START keep default with no rules,
 *   on RULES_UPDATE keep the previous ruleset in force.
 */
export function handleCompileResult(result) {
  if (result && result.ok === true && result.ruleset) {
    return {
      ok: true,
      status: 200,
      body: {
        decision: 'ACK',
        reason_codes: ['NONE'],
        matched_rules: [],
        actions: []
      },
      ruleset: result.ruleset
    };
  }

  const fallbackRuleset = result?.previousRuleset
    ? result.previousRuleset
    : {
        version: result?.version ?? null,
        default: result?.default ?? { decision: 'APPROVE', reason: 'NONE' },
        rules: [],
        factNames: new Set()
      };

  return {
    ok: false,
    status: 422,
    error: 'COMPILATION_FAILED',
    body: { error: 'COMPILATION_FAILED' },
    ruleset: fallbackRuleset,
    errors: Array.isArray(result?.errors) ? result.errors : ['Rule compilation failed']
  };
}
