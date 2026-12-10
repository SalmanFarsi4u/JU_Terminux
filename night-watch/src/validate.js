// Request and event validation: maps invalid input to the 400 error codes of the problem statement (section 8.4).
// Pure and stateless: never reads or changes session state, never consumes a seq.
//
// Result shape (all functions):
//   ok:    { ok: true, ... }
//   error: { ok: false, status: 400, error: '<CODE>', message: '<human readable detail>' }
// The API sends only { error: <CODE> } as the body; `message` is for logs.

export const EVENT_TYPES = [
  'ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN',
  'MFS_CASHOUT', 'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT',
  'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER',
];
export const MONEY_OUT_TYPES = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
export const MONEY_IN_TYPES = ['SALARY_CREDIT', 'REMITTANCE_IN'];
export const MONEY_TYPES = [...MONEY_OUT_TYPES, ...MONEY_IN_TYPES];

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------- field rules ----------
// A rule is { desc, check(value) } (+ `fields` for objects, `item` for arrays).
const rule = (desc, check) => ({ desc, check });

const str = rule('a string', (v) => typeof v === 'string');
const bool = rule('a boolean', (v) => typeof v === 'boolean');
const int = rule('an integer', (v) => Number.isSafeInteger(v));
const int0 = rule('a non-negative integer', (v) => Number.isSafeInteger(v) && v >= 0);
const posInt = rule('a positive integer', (v) => Number.isSafeInteger(v) && v > 0);
const oneOf = (list) => rule(`one of ${list.join(', ')}`, (v) => list.includes(v));
const anyObject = rule('an object', isObj);

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
function validDate(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
const ts = rule('a timestamp YYYY-MM-DDTHH:MM:SS+06:00', (v) => {
  if (typeof v !== 'string') return false;
  const m = TS_RE.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return validDate(y, mo, d) && h < 24 && mi < 60 && s < 60;
});
const dateOnly = rule('a date YYYY-MM-DD', (v) => {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return !!m && validDate(Number(m[1]), Number(m[2]), Number(m[3]));
});

const obj = (fields) => ({ desc: 'an object', check: isObj, fields });
const arrayOf = (item) => ({ desc: 'an array', check: Array.isArray, item });

// Modifiers. Default is "required and not null". Absent or null => MISSING_FIELD.
const optional = (r) => ({ ...r, optional: true });         // may be absent or null (memo)
const nullable = (r) => ({ ...r, nullable: true });         // key required, value may be null (first_seen)

// ---------- schemas (problem statement sections 7.2 - 7.7) ----------
const ENVELOPE = { session_id: str, seq: posInt, type: str, ts, received_at: ts };

const customer = obj({
  id: str,
  segment: oneOf(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']),
  age_band: oneOf(['18-25', '26-35', '36-45', '46-59', '60+']),
  account_age_days: int0,
  last_active_days: int0,
  avg_monthly_out: int0,
  home_geo: str,
});
const counterparty = obj({
  account_id: str, bank: str, name: str,
  first_seen: nullable(dateOnly),
});
const merchant = obj({ id: str, category: str, country: str });
const beneficiary = obj({ account_id: str, bank: str, name: str });
const rulesObject = anyObject; // rulesets are always well-formed (Rule Language 1.1): only check it is an object

const config = obj({
  night_start: ts,
  night_end: ts,
  hold_capacity_per_hour: int0,
  gap_timeout_ms: int0,
  accounts: arrayOf(obj({ account_id: str, customer_id: str, balance: int })),
  rules: rulesObject,
});

const TYPE_FIELDS = {
  SESSION_START: { config },
  SESSION_END: {},
  RULES_UPDATE: { rules: rulesObject },
  ANALYST_VERDICT: { ref_seq: posInt, verdict: oneOf(['FRAUD', 'LEGIT']) },
  BENEFICIARY_ADD: { customer, beneficiary },
  BILL_PAY: { customer, account_id: str, amount: posInt, biller_category: str },
  CARD_TXN: {
    customer, account_id: str, amount: posInt, card_id: str, merchant,
    entry_mode: oneOf(['ONLINE', 'POS']),
  },
  DEVICE_CHANGE: { customer, old_device_id: str, new_device_id: str },
  LOGIN: { customer, device_id: str, geo: str, success: bool },
  MFS_CASHOUT: {
    customer, account_id: str, amount: posInt, agent_id: str, geo: str, memo: optional(str),
  },
  PASSWORD_RESET: { customer, device_id: str, method: str },
  REMITTANCE_IN: { customer, account_id: str, amount: posInt, source_country: str },
  SALARY_CREDIT: { customer, account_id: str, amount: posInt, source: str },
  SIM_SWAP: { customer },
  TRANSFER: {
    customer, account_id: str, amount: posInt,
    rail: oneOf(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']),
    device_id: str, geo: str, counterparty, memo: optional(str),
  },
};

// ---------- engine ----------
function fail(error, message) {
  const e = new Error(message);
  e.validation = { ok: false, status: 400, error, message };
  throw e;
}

function checkField(value, r, path) {
  if (!r.check(value)) fail('INVALID_FIELD', `${path} must be ${r.desc}`);
  if (r.fields) checkFields(value, r.fields, path);
  if (r.item) {
    value.forEach((el, i) => {
      if (el === null || el === undefined) fail('MISSING_FIELD', `${path}[${i}] is required`);
      checkField(el, r.item, `${path}[${i}]`);
    });
  }
}

function checkFields(source, fields, prefix) {
  for (const [name, r] of Object.entries(fields)) {
    const path = prefix ? `${prefix}.${name}` : name;
    const present = has(source, name);
    const value = present ? source[name] : undefined;
    if (r.optional && (!present || value === null)) continue;
    if (r.nullable) {
      if (!present) fail('MISSING_FIELD', `${path} is required (it may be null)`);
      if (value === null) continue;
    } else if (!present || value === null || value === undefined) {
      fail('MISSING_FIELD', `${path} is required`);
    }
    checkField(value, r, path);
  }
}

// ---------- public API ----------

/** Parse the raw request body text. Returns { ok:true, value } or a MALFORMED_JSON error. */
export function parseBody(rawText) {
  let value;
  try {
    value = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, error: 'MALFORMED_JSON', message: 'body is not valid JSON' };
  }
  if (!isObj(value)) {
    return { ok: false, status: 400, error: 'MALFORMED_JSON', message: 'body is not a JSON object' };
  }
  return { ok: true, value };
}

/**
 * Validate the shape of one parsed event: envelope, known type, type-specific fields.
 * Needs no session. Unlisted extra fields are ignored. Returns { ok:true, event } (the same object).
 */
export function validateEvent(event) {
  try {
    if (!isObj(event)) fail('MALFORMED_JSON', 'event is not a JSON object');
    // 1. envelope fields must exist (absent or null => MISSING_FIELD)
    for (const name of Object.keys(ENVELOPE)) {
      if (!has(event, name) || event[name] === null) fail('MISSING_FIELD', `${name} is required`);
    }
    // 2. the type decides which other fields are required
    if (typeof event.type !== 'string') fail('INVALID_FIELD', 'type must be a string');
    if (!EVENT_TYPES.includes(event.type)) fail('UNKNOWN_TYPE', `unknown event type ${event.type}`);
    // 3. envelope types, then type-specific fields
    checkFields(event, ENVELOPE, '');
    checkFields(event, TYPE_FIELDS[event.type], '');
    return { ok: true, event };
  } catch (err) {
    if (err.validation) return err.validation;
    throw err;
  }
}

/**
 * UNKNOWN_ACCOUNT check, kept separate because it needs the session's accounts.
 * `hasAccount(accountId)` -> boolean is supplied by the caller. Does not touch any state.
 * Checks money events' account_id and the counterparty of an INTERNAL transfer.
 */
export function validateAccounts(event, hasAccount) {
  if (MONEY_TYPES.includes(event.type) && !hasAccount(event.account_id)) {
    return { ok: false, status: 400, error: 'UNKNOWN_ACCOUNT', message: `unknown account ${event.account_id}` };
  }
  if (event.type === 'TRANSFER' && event.rail === 'INTERNAL' && !hasAccount(event.counterparty.account_id)) {
    return {
      ok: false, status: 400, error: 'UNKNOWN_ACCOUNT',
      message: `unknown counterparty account ${event.counterparty.account_id}`,
    };
  }
  return { ok: true };
}

/** UNKNOWN_SESSION result, used by the API when no session exists for a non-SESSION_START event. */
export function unknownSession(sessionId) {
  return { ok: false, status: 400, error: 'UNKNOWN_SESSION', message: `no SESSION_START for ${sessionId}` };
}
