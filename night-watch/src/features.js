/**
 * Historical Feature & Built-in Fact Engine for NIGHT WATCH.
 * Strictly follows Night_Watch_Rule_Language.pdf (§1.5, §1.6, §2).
 * Purely read-only with respect to session state.
 */

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 86400 * 1000;

export const MONEY_OUT_TYPES = new Set([
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
]);

export const MONEY_IN_TYPES = new Set([
  'SALARY_CREDIT',
  'REMITTANCE_IN',
]);

/**
 * Parse event timestamp to epoch milliseconds.
 * @param {object} event
 * @returns {number}
 */
export function getEventTsMs(event) {
  if (typeof event._tsMs === 'number') {
    return event._tsMs;
  }
  return Date.parse(event.ts);
}

/**
 * Return Dhaka (+06:00) calendar components for an epoch timestamp.
 * @param {number} tsMs
 * @returns {{ year: number, month: number, day: number, hour: number }}
 */
export function getDhakaParts(tsMs) {
  const shifted = new Date(tsMs + DHAKA_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
  };
}

/**
 * Return Dhaka clock hour key "YYYY-MM-DDTHH" for hold-capacity accounting.
 * @param {number} tsMs
 * @returns {string}
 */
export function getDhakaHourKey(tsMs) {
  const { year, month, day, hour } = getDhakaParts(tsMs);
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  return `${year}-${mm}-${dd}T${hh}`;
}

/**
 * Compute whole Dhaka calendar days between a YYYY-MM-DD date string and tsMs.
 * @param {string} dateStr
 * @param {number} tsMs
 * @returns {number | null}
 */
function getDhakaDateDiffDays(dateStr, tsMs) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;
  const firstUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const { year, month, day } = getDhakaParts(tsMs);
  const currUtc = Date.UTC(year, month - 1, day);
  return Math.floor((currUtc - firstUtc) / MS_PER_DAY);
}

/**
 * Resolve a dotted path on an object. Absent, null, or array traversal returns undefined.
 * Empty string "", 0, and false are treated as present.
 * @param {object} obj
 * @param {string} path
 * @returns {unknown}
 */
export function getPathValue(obj, path) {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = path.split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
    cur = cur[part];
  }
  if (cur === null || cur === undefined || Array.isArray(cur) || typeof cur === 'object') {
    return undefined;
  }
  return cur;
}

const BUILTIN_FACT_REGISTRY = {
  'account.balance': (event, session) => {
    if (!MONEY_OUT_TYPES.has(event.type)) return null;
    const acc = session.accounts?.get(event.account_id);
    if (!acc) return null;
    return acc.available ?? acc.availableBalance ?? acc.balance ?? null;
  },

  'txn.hour': (event) => {
    if (!MONEY_OUT_TYPES.has(event.type)) return null;
    const tsMs = getEventTsMs(event);
    return Number.isFinite(tsMs) ? getDhakaParts(tsMs).hour : null;
  },

  'txn.geo_is_home': (event) => {
    if (!MONEY_OUT_TYPES.has(event.type)) return null;
    if (typeof event.geo !== 'string' || typeof event.customer?.home_geo !== 'string') {
      return null;
    }
    return event.geo === event.customer.home_geo;
  },

  'txn.amount_pct_of_monthly_avg': (event) => {
    if (!MONEY_OUT_TYPES.has(event.type)) return null;
    if (typeof event.amount !== 'number' || typeof event.customer?.avg_monthly_out !== 'number') {
      return null;
    }
    return Math.floor((event.amount * 100) / Math.max(1, event.customer.avg_monthly_out));
  },

  'counterparty.is_new': (event) => {
    if (event.type !== 'TRANSFER') return null;
    if (!event.counterparty || !Object.prototype.hasOwnProperty.call(event.counterparty, 'first_seen')) {
      return null;
    }
    return event.counterparty.first_seen === null;
  },

  'counterparty.first_seen_days': (event) => {
    if (event.type !== 'TRANSFER') return null;
    if (typeof event.counterparty?.first_seen !== 'string') return null;
    const tsMs = getEventTsMs(event);
    if (!Number.isFinite(tsMs)) return null;
    return getDhakaDateDiffDays(event.counterparty.first_seen, tsMs);
  },

  'counterparty.confirmed_fraud': (event, session) => {
    if (event.type !== 'TRANSFER') return null;
    const cpId = event.counterparty?.account_id;
    if (cpId === undefined || cpId === null) return null;
    const fraudSet = session.fraudPayees ?? session.confirmedFraudPayees;
    return Boolean(fraudSet?.has(cpId));
  },

  'counterparty.mins_since_beneficiary_add': (event, session) => {
    if (event.type !== 'TRANSFER') return null;
    const custId = event.customer?.id;
    const cpId = event.counterparty?.account_id;
    if (custId === undefined || custId === null || cpId === undefined || cpId === null) {
      return null;
    }
    const currTs = getEventTsMs(event);
    const history = session.history || [];
    let bestTs = -Infinity;
    for (let i = 0; i < history.length; i++) {
      const h = history[i];
      if (
        h.type === 'BENEFICIARY_ADD' &&
        h.customer?.id === custId &&
        h.beneficiary?.account_id === cpId
      ) {
        const hTs = getEventTsMs(h);
        if (hTs <= currTs && hTs >= bestTs) {
          bestTs = hTs;
        }
      }
    }
    return bestTs === -Infinity ? null : Math.floor((currTs - bestTs) / MS_PER_MINUTE);
  },
};

const OUTGOING_PAYMENT_TYPES = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const isAmountAtLeast10k = (e) => typeof e.amount === 'number' && e.amount >= 10000;
const isAmountAtMost100 = (e) => typeof e.amount === 'number' && e.amount <= 100;
const isFailedLogin = (e) => e.success === false;
const isSuccessLogin = (e) => e.success === true;
const isNewCounterparty = (e) => e.counterparty?.first_seen === null || e.counterparty?.first_seen === undefined;

/**
 * Complete registry of all 49 official historical features (Rule Language §2).
 */
const FEATURE_REGISTRY = {
  'f.agents_90m': {
    kind: 'distinct_count',
    eventTypes: new Set(['MFS_CASHOUT']),
    keyPath: 'account_id',
    valuePath: 'agent_id',
    windowMinutes: 90,
    includeCurrent: true,
  },
  'f.bills_20m': {
    kind: 'count',
    eventTypes: new Set(['BILL_PAY']),
    keyPath: 'account_id',
    windowMinutes: 20,
    includeCurrent: false,
  },
  'f.card_30m': {
    kind: 'count',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    windowMinutes: 30,
    includeCurrent: false,
  },
  'f.card_cnt_5m': {
    kind: 'count',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    windowMinutes: 5,
    includeCurrent: false,
  },
  'f.card_count_10m': {
    kind: 'count',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    windowMinutes: 10,
    includeCurrent: false,
  },
  'f.card_max_120m': {
    kind: 'max',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    valuePath: 'amount',
    windowMinutes: 120,
    includeCurrent: true,
  },
  'f.card_max_30m': {
    kind: 'max',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    valuePath: 'amount',
    windowMinutes: 30,
    includeCurrent: false,
  },
  'f.card_txn_15m': {
    kind: 'count',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    windowMinutes: 15,
    includeCurrent: false,
  },
  'f.cash_count_60m': {
    kind: 'count',
    eventTypes: new Set(['MFS_CASHOUT']),
    keyPath: 'customer.id',
    windowMinutes: 60,
    includeCurrent: false,
  },
  'f.cash_max_45m': {
    kind: 'max',
    eventTypes: new Set(['MFS_CASHOUT']),
    keyPath: 'account_id',
    valuePath: 'amount',
    windowMinutes: 45,
    includeCurrent: false,
  },
  'f.cashouts_10m': {
    kind: 'count',
    eventTypes: new Set(['MFS_CASHOUT']),
    keyPath: 'account_id',
    windowMinutes: 10,
    includeCurrent: false,
  },
  'f.cp_senders_30m': {
    kind: 'distinct_count',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'counterparty.account_id',
    valuePath: 'account_id',
    windowMinutes: 30,
    includeCurrent: true,
  },
  'f.cust_amt_60m': {
    kind: 'sum',
    eventTypes: new Set(['TRANSFER', 'LOGIN']),
    keyPath: 'customer.id',
    valuePath: 'amount',
    windowMinutes: 60,
    includeCurrent: false,
  },
  'f.dev_big_60m': {
    kind: 'count',
    eventTypes: new Set(['TRANSFER', 'MFS_CASHOUT']),
    keyPath: 'device_id',
    windowMinutes: 60,
    includeCurrent: false,
    filter: isAmountAtLeast10k,
  },
  'f.dev_fail_30m': {
    kind: 'count',
    eventTypes: new Set(['LOGIN']),
    keyPath: 'device_id',
    windowMinutes: 30,
    includeCurrent: false,
    filter: isFailedLogin,
  },
  'f.dev_people_60m': {
    kind: 'distinct_count',
    eventTypes: new Set(['LOGIN', 'TRANSFER']),
    keyPath: 'device_id',
    valuePath: 'customer.id',
    windowMinutes: 60,
    includeCurrent: false,
  },
  'f.devices_60m': {
    kind: 'distinct_count',
    eventTypes: new Set(['LOGIN']),
    keyPath: 'customer.id',
    valuePath: 'device_id',
    windowMinutes: 60,
    includeCurrent: false,
  },
  'f.failed_25m': {
    kind: 'count',
    eventTypes: new Set(['LOGIN']),
    keyPath: 'customer.id',
    windowMinutes: 25,
    includeCurrent: false,
    filter: isFailedLogin,
  },
  'f.last_memo': {
    kind: 'latest_field',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'account_id',
    valuePath: 'memo',
  },
  'f.last_out_memo': {
    kind: 'latest_field',
    eventTypes: new Set(['TRANSFER', 'MFS_CASHOUT']),
    keyPath: 'account_id',
    valuePath: 'memo',
  },
  'f.last_reset_method': {
    kind: 'latest_field',
    eventTypes: new Set(['PASSWORD_RESET']),
    keyPath: 'customer.id',
    valuePath: 'method',
  },
  'f.mins_since_device_change': {
    kind: 'mins_since',
    eventTypes: new Set(['DEVICE_CHANGE']),
    keyPath: 'customer.id',
  },
  'f.mins_since_fail': {
    kind: 'mins_since',
    eventTypes: new Set(['LOGIN']),
    keyPath: 'customer.id',
    filter: isFailedLogin,
  },
  'f.mins_since_login': {
    kind: 'mins_since',
    eventTypes: new Set(['LOGIN']),
    keyPath: 'customer.id',
    filter: isSuccessLogin,
  },
  'f.mins_since_out': {
    kind: 'mins_since',
    eventTypes: new Set(OUTGOING_PAYMENT_TYPES),
    keyPath: 'account_id',
  },
  'f.mins_since_reset': {
    kind: 'mins_since',
    eventTypes: new Set(['PASSWORD_RESET']),
    keyPath: 'customer.id',
  },
  'f.mins_since_sim_swap': {
    kind: 'mins_since',
    eventTypes: new Set(['SIM_SWAP']),
    keyPath: 'customer.id',
  },
  'f.new_device': {
    kind: 'latest_field',
    eventTypes: new Set(['DEVICE_CHANGE']),
    keyPath: 'customer.id',
    valuePath: 'new_device_id',
  },
  'f.out_cnt_60m': {
    kind: 'count',
    eventTypes: new Set(OUTGOING_PAYMENT_TYPES),
    keyPath: 'account_id',
    windowMinutes: 60,
    includeCurrent: false,
  },
  'f.out_new_sum_90m': {
    kind: 'sum',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'account_id',
    valuePath: 'amount',
    windowMinutes: 90,
    includeCurrent: false,
    filter: isNewCounterparty,
  },
  'f.out_sum_30m_inc': {
    kind: 'sum',
    eventTypes: new Set(OUTGOING_PAYMENT_TYPES),
    keyPath: 'account_id',
    valuePath: 'amount',
    windowMinutes: 30,
    includeCurrent: true,
  },
  'f.payers_60m': {
    kind: 'distinct_count',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'counterparty.account_id',
    valuePath: 'account_id',
    windowMinutes: 60,
    includeCurrent: false,
  },
  'f.senders_15m': {
    kind: 'distinct_count',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'counterparty.account_id',
    valuePath: 'account_id',
    windowMinutes: 15,
    includeCurrent: true,
  },
  'f.senders_to_cp_60m': {
    kind: 'distinct_count',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'counterparty.account_id',
    valuePath: 'account_id',
    windowMinutes: 60,
    includeCurrent: true,
  },
  'f.small_card_10m': {
    kind: 'count',
    eventTypes: new Set(['CARD_TXN']),
    keyPath: 'card_id',
    windowMinutes: 10,
    includeCurrent: false,
    filter: isAmountAtMost100,
  },
  'f.tr_max_60m': {
    kind: 'max',
    eventTypes: new Set(['TRANSFER']),
    keyPath: 'account_id',
    valuePath: 'amount',
    windowMinutes: 60,
    includeCurrent: false,
  },
};

for (const n of [20, 30, 45, 60]) {
  FEATURE_REGISTRY[`f.failed_logins_${n}m`] = {
    kind: 'count',
    eventTypes: new Set(['LOGIN']),
    keyPath: 'customer.id',
    windowMinutes: n,
    includeCurrent: false,
    filter: isFailedLogin,
  };
}

for (const n of [10, 15, 20, 25, 30]) {
  FEATURE_REGISTRY[`f.out_count_${n}m`] = {
    kind: 'count',
    eventTypes: new Set(OUTGOING_PAYMENT_TYPES),
    keyPath: 'account_id',
    windowMinutes: n,
    includeCurrent: false,
  };
}

for (const n of [15, 30, 60, 90]) {
  FEATURE_REGISTRY[`f.out_sum_${n}m`] = {
    kind: 'sum',
    eventTypes: new Set(OUTGOING_PAYMENT_TYPES),
    keyPath: 'account_id',
    valuePath: 'amount',
    windowMinutes: n,
    includeCurrent: false,
  };
}

/**
 * Compute a single historical feature from FEATURE_REGISTRY.
 * @param {object} def
 * @param {object} event
 * @param {object} session
 * @returns {string | number | null}
 */
function evaluateFeatureDef(def, event, session) {
  const currentKey = getPathValue(event, def.keyPath);
  if (currentKey === undefined) {
    return null;
  }

  const history = session.history || [];
  const currTs = getEventTsMs(event);

  if (def.kind === 'latest_field' || def.kind === 'mins_since') {
    // Latest qualifying event with timestamp <= currTs (ties broken by later history position).
    let bestTs = -Infinity;
    let bestEvent = null;
    for (let i = 0; i < history.length; i++) {
      const h = history[i];
      if (!def.eventTypes.has(h.type)) continue;
      if (getPathValue(h, def.keyPath) !== currentKey) continue;
      if (def.filter && !def.filter(h)) continue;
      const hTs = getEventTsMs(h);
      if (hTs > currTs) continue;
      if (hTs >= bestTs) {
        bestTs = hTs;
        bestEvent = h;
      }
    }
    if (!bestEvent) return null;
    if (def.kind === 'mins_since') {
      return Math.floor((currTs - bestTs) / MS_PER_MINUTE);
    }
    const val = getPathValue(bestEvent, def.valuePath);
    return val === undefined ? null : val;
  }

  const windowStart = currTs - def.windowMinutes * MS_PER_MINUTE;

  let count = 0;
  let sum = 0;
  let maxVal = null;
  const distinct = def.kind === 'distinct_count' ? new Set() : null;

  const visit = (cand) => {
    if (!def.eventTypes.has(cand.type)) return;
    if (getPathValue(cand, def.keyPath) !== currentKey) return;
    if (def.filter && !def.filter(cand)) return;

    if (def.kind === 'count') {
      count += 1;
    } else if (def.kind === 'sum') {
      const v = getPathValue(cand, def.valuePath);
      if (typeof v === 'number') sum += v;
    } else if (def.kind === 'max') {
      const v = getPathValue(cand, def.valuePath);
      if (typeof v === 'number' && (maxVal === null || v > maxVal)) {
        maxVal = v;
      }
    } else if (def.kind === 'distinct_count') {
      const v = getPathValue(cand, def.valuePath);
      if (v !== undefined) distinct.add(v);
    }
  };

  // Scan all history entries (sequence order does not guarantee timestamp order).
  for (let i = 0; i < history.length; i++) {
    const h = history[i];
    const hTs = getEventTsMs(h);
    if (hTs >= windowStart && hTs <= currTs) {
      visit(h);
    }
  }

  if (def.includeCurrent) {
    visit(event);
  }

  if (def.kind === 'count') return count;
  if (def.kind === 'sum') return sum;
  if (def.kind === 'max') return maxVal;
  return distinct.size;
}

/**
 * Check if a keyword is defined in the official Keyword Table.
 * @param {string} keyword
 * @returns {boolean}
 */
export function isKnownKeyword(keyword) {
  if (typeof keyword !== 'string') return false;
  if (keyword.startsWith('event.')) return keyword.length > 6;
  return (
    Object.prototype.hasOwnProperty.call(BUILTIN_FACT_REGISTRY, keyword) ||
    Object.prototype.hasOwnProperty.call(FEATURE_REGISTRY, keyword)
  );
}

/**
 * Check if a keyword is a built-in fact or historical feature (not event.*).
 * @param {string} keyword
 * @returns {boolean}
 */
export function isReportableFactKeyword(keyword) {
  return (
    Object.prototype.hasOwnProperty.call(BUILTIN_FACT_REGISTRY, keyword) ||
    Object.prototype.hasOwnProperty.call(FEATURE_REGISTRY, keyword)
  );
}

/**
 * Resolve a single keyword (event.*, built-in fact, or f.<name>).
 * Unknown keywords return undefined.
 * @param {string} keyword
 * @param {object} event
 * @param {object} session
 * @returns {string | number | boolean | null | undefined}
 */
export function resolveFact(keyword, event, session) {
  if (typeof keyword !== 'string') return undefined;

  if (keyword.startsWith('event.')) {
    return getPathValue(event, keyword.slice(6));
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN_FACT_REGISTRY, keyword)) {
    return BUILTIN_FACT_REGISTRY[keyword](event, session);
  }
  if (Object.prototype.hasOwnProperty.call(FEATURE_REGISTRY, keyword)) {
    return evaluateFeatureDef(FEATURE_REGISTRY[keyword], event, session);
  }
  return undefined;
}

/**
 * Compute all requested reportable facts (built-in facts and features) for an event.
 * Missing values are represented as null. Unknown or event.* keywords are omitted.
 * @param {Iterable<string>} factNames
 * @param {object} event
 * @param {object} session
 * @returns {Record<string, string | number | boolean | null>}
 */
export function computeFacts(factNames, event, session) {
  const result = {};
  for (const name of factNames) {
    if (!isReportableFactKeyword(name)) continue;
    const val = resolveFact(name, event, session);
    result[name] = val === undefined ? null : val;
  }
  return result;
}
