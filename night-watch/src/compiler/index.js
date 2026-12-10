// Rule compilation interface: turns an English ruleset into a compiled ruleset.
import { createHash } from 'node:crypto';
import { buildPrompt } from './prompt.js';
import { callGemini, callGroq } from './llm.js';
import { checkCompiledRule, collectFactNames } from './checks.js';
import { handleCompileResult } from './outcome.js';

const DEFAULT_TOTAL_BUDGET_MS = 6000;
const DEFAULT_CALL_TIMEOUT_MS = 3000;

const ruleCache = new Map();

export function clearCompilerCache() {
  ruleCache.clear();
}

function hashRuleText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeCompiledRule(sourceRule, compiledRule) {
  const normalizedThen = {
    decision: compiledRule.then.decision,
    reason: compiledRule.then.reason
  };
  if (compiledRule.then.decision === 'DECLINE') {
    normalizedThen.freeze = compiledRule.then.freeze === true;
  }

  return {
    id: sourceRule.id,
    priority: sourceRule.priority,
    enabled: true,
    when: compiledRule.when,
    then: normalizedThen,
    stop: compiledRule.stop
  };
}

function extractCompiledArray(rawResponse) {
  if (Array.isArray(rawResponse)) {
    return rawResponse;
  }
  if (rawResponse && Array.isArray(rawResponse.rules)) {
    return rawResponse.rules;
  }
  return null;
}

function getProviders(options) {
  if (typeof options.llmClient === 'function') {
    return [{ name: 'mock', call: options.llmClient }];
  }

  const providers = [];
  if (options.geminiApiKey || process.env.GEMINI_API_KEY) {
    providers.push({
      name: 'gemini',
      call: (prompt, callOpts) =>
        callGemini(prompt, { ...callOpts, apiKey: options.geminiApiKey ?? process.env.GEMINI_API_KEY })
    });
  }
  if (options.groqApiKey || process.env.GROQ_API_KEY) {
    providers.push({
      name: 'groq',
      call: (prompt, callOpts) =>
        callGroq(prompt, { ...callOpts, apiKey: options.groqApiKey ?? process.env.GROQ_API_KEY })
    });
  }
  return providers;
}

async function compileUncachedBatch(uncachedRules, providers, deadlineMs) {
  const compiledById = new Map();
  let pending = [...uncachedRules];
  let previousErrors = [];

  for (const provider of providers) {
    for (let attempt = 0; attempt < 2 && pending.length > 0; attempt += 1) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 150) {
        previousErrors.push('Compilation time budget exhausted');
        return { compiledById, errors: previousErrors };
      }

      const timeoutMs = Math.min(DEFAULT_CALL_TIMEOUT_MS, remainingMs);
      const prompt = buildPrompt(pending, attempt > 0 ? { previousErrors } : {});

      let rawResponse;
      try {
        rawResponse = await provider.call(prompt, { timeoutMs });
      } catch (err) {
        previousErrors = [`${provider.name} call failed: ${err.message}`];
        break; // Move to fallback provider on transport/API/timeout errors.
      }

      const candidateArray = extractCompiledArray(rawResponse);
      if (!candidateArray) {
        previousErrors = [`${provider.name} response did not contain a rules array`];
        continue;
      }

      const byId = new Map();
      for (const item of candidateArray) {
        if (item && typeof item.id === 'string') {
          byId.set(item.id, item);
        }
      }

      const nextPending = [];
      const roundErrors = [];

      for (const sourceRule of pending) {
        const candidate = byId.get(sourceRule.id);
        if (!candidate) {
          nextPending.push(sourceRule);
          roundErrors.push(`Rule "${sourceRule.id}" missing from ${provider.name} output`);
          continue;
        }
        const problems = checkCompiledRule(sourceRule, candidate);
        if (problems.length > 0) {
          nextPending.push(sourceRule);
          for (const p of problems) {
            roundErrors.push(`Rule "${sourceRule.id}": ${p}`);
          }
          continue;
        }
        compiledById.set(sourceRule.id, normalizeCompiledRule(sourceRule, candidate));
      }

      pending = nextPending;
      previousErrors = roundErrors;
    }

    if (pending.length === 0) {
      break;
    }
  }

  return { compiledById, errors: pending.length > 0 ? previousErrors : [] };
}

/**
 * Compiles an organizer ruleset into the sorted, validated engine structure.
 * Returns the handleCompileResult(...) envelope (200 ACK on success, 422 on failure).
 */
export async function compileRuleset(ruleset, options = {}) {
  if (!ruleset || typeof ruleset !== 'object' || !Array.isArray(ruleset.rules) || !ruleset.default) {
    return handleCompileResult({
      ok: false,
      version: ruleset?.version ?? null,
      default: ruleset?.default,
      previousRuleset: options.previousRuleset,
      errors: ['Invalid ruleset structure']
    });
  }

  const useCache = options.useCache !== false;
  const enabledRules = ruleset.rules.filter((r) => r && r.enabled === true);

  const resolvedById = new Map();
  const uncached = [];

  for (const rule of enabledRules) {
    if (typeof rule.id !== 'string' || typeof rule.text !== 'string' || !Number.isInteger(rule.priority)) {
      return handleCompileResult({
        ok: false,
        version: ruleset.version,
        default: ruleset.default,
        previousRuleset: options.previousRuleset,
        errors: [`Invalid source rule definition for "${String(rule?.id)}"`]
      });
    }

    if (useCache) {
      const cached = ruleCache.get(hashRuleText(rule.text));
      if (cached) {
        resolvedById.set(rule.id, {
          id: rule.id,
          priority: rule.priority,
          enabled: true,
          when: cached.when,
          then: cached.then,
          stop: cached.stop
        });
        continue;
      }
    }
    uncached.push(rule);
  }

  if (uncached.length > 0) {
    const providers = getProviders(options);
    if (providers.length === 0) {
      return handleCompileResult({
        ok: false,
        version: ruleset.version,
        default: ruleset.default,
        previousRuleset: options.previousRuleset,
        errors: ['No LLM provider configured (set GEMINI_API_KEY or GROQ_API_KEY)']
      });
    }

    const totalBudgetMs = options.timeoutMs ?? DEFAULT_TOTAL_BUDGET_MS;
    const deadlineMs = Date.now() + totalBudgetMs;
    const { compiledById, errors } = await compileUncachedBatch(uncached, providers, deadlineMs);

    if (errors.length > 0 || compiledById.size !== uncached.length) {
      return handleCompileResult({
        ok: false,
        version: ruleset.version,
        default: ruleset.default,
        previousRuleset: options.previousRuleset,
        errors: errors.length > 0 ? errors : ['Incomplete rule compilation']
      });
    }

    for (const rule of uncached) {
      const compiled = compiledById.get(rule.id);
      resolvedById.set(rule.id, compiled);
      if (useCache) {
        ruleCache.set(hashRuleText(rule.text), {
          when: compiled.when,
          then: compiled.then,
          stop: compiled.stop
        });
      }
    }
  }

  const sortedRules = [...resolvedById.values()].sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const factNames = new Set();
  for (const rule of sortedRules) {
    collectFactNames(rule.when, factNames);
  }

  return handleCompileResult({
    ok: true,
    ruleset: {
      version: ruleset.version,
      default: {
        decision: ruleset.default.decision,
        reason: ruleset.default.reason
      },
      rules: sortedRules,
      factNames
    }
  });
}
