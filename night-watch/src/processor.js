// Integration glue: the function sequencing.js calls for each event, in seq order.
// For SESSION_START and RULES_UPDATE it compiles the English rules first and hands the result to
// pipeline.js (which reads event._compiledRuleset / event._compilationFailed). Everything else goes
// straight to pipeline.processEvent. No banking or rule logic lives here.
import { processEvent } from './pipeline.js';
import { compileRuleset } from './compiler/index.js';

/**
 * @param {object} [options]
 * @param {Function} [options.compile] replacement for compileRuleset (tests)
 * @param {object}   [options.compileOptions] passed to compileRuleset (e.g. { llmClient } in tests)
 * @returns {(session: object, event: object) => Promise<{status:number, body:object}>}
 */
export function createProcessor({ compile = compileRuleset, compileOptions = {} } = {}) {
  return async function process(session, event) {
    if (event.type === 'SESSION_START' || event.type === 'RULES_UPDATE') {
      const rules = event.type === 'SESSION_START' ? event.config?.rules : event.rules;
      let result;
      try {
        result = await compile(rules, { ...compileOptions, previousRuleset: session.ruleset });
      } catch (err) {
        console.error('[compile] unexpected error:', err && err.message ? err.message : err);
        result = { ok: false };
      }
      if (result && result.ok && result.ruleset) {
        event._compiledRuleset = result.ruleset;
      } else {
        event._compilationFailed = true;
      }
    }
    return processEvent(session, event);
  };
}
