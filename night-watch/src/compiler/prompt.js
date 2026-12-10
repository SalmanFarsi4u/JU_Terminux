// LLM prompt construction for translating rule text into structured JSON.

const EVENT_TYPE_CATALOG = [
  'LOGIN: customer tried to log in, on a device, from a place; success says whether it worked',
  'DEVICE_CHANGE: customer moved the account from old_device_id to new_device_id',
  'SIM_SWAP: customer SIM card was replaced',
  'PASSWORD_RESET: customer password was reset by a method (e.g. SMS_OTP, CALL_CENTER)',
  'BENEFICIARY_ADD: customer saved a new payee (beneficiary)',
  'TRANSFER: money sent from customer account to a payee account over a rail',
  'MFS_CASHOUT: cash taken out through a mobile financial services agent',
  'CARD_TXN: payment with customer card at a merchant (ONLINE or POS)',
  'BILL_PAY: bill paid from customer account',
  'SALARY_CREDIT: salary paid into customer account',
  'REMITTANCE_IN: money sent into customer account from abroad',
  'ANALYST_VERDICT: analysts verdict (FRAUD or LEGIT) on an earlier event'
];

const EVENT_FIELD_CATALOG = [
  'event.type (string: LOGIN|DEVICE_CHANGE|SIM_SWAP|PASSWORD_RESET|BENEFICIARY_ADD|TRANSFER|MFS_CASHOUT|CARD_TXN|BILL_PAY|SALARY_CREDIT|REMITTANCE_IN|ANALYST_VERDICT)',
  'event.amount (integer: amount in whole Taka; money events)',
  'event.account_id (string: customer own account; money events)',
  'event.customer.id (string)',
  'event.customer.segment (string: STUDENT|SALARIED|BUSINESS|ELDERLY|EXPAT_FAMILY|GENERAL)',
  'event.customer.age_band (string: 18-25|26-35|36-45|46-59|60+)',
  'event.customer.account_age_days (integer: days since account opened)',
  'event.customer.last_active_days (integer: days since last activity before tonight)',
  'event.customer.avg_monthly_out (integer: average monthly outgoing Taka)',
  'event.customer.home_geo (string: customer usual city or district)',
  'event.geo (string: city/district where event was made; transfer, MFS cash-out, login)',
  'event.device_id (string: device used; transfer, login, password reset)',
  'event.rail (string: NPSB|BEFTN|RTGS|INTERNAL)',
  'event.memo (string: free text written by customer on transfer or MFS cash-out)',
  'event.counterparty.account_id (string: payee account on transfer)',
  'event.counterparty.bank (string: payee bank on transfer)',
  'event.counterparty.name (string: payee name on transfer)',
  'event.counterparty.first_seen (string|null: date first paid this payee, or null if never; transfer)',
  'event.agent_id (string: MFS agent who paid cash out)',
  'event.card_id (string: card used on card payment)',
  'event.merchant.id (string: merchant on card payment)',
  'event.merchant.category (string: merchant category, e.g. GROCERY)',
  'event.merchant.country (string: merchant country, e.g. BD)',
  'event.entry_mode (string: ONLINE|POS)',
  'event.biller_category (string: kind of bill, e.g. ELECTRICITY)',
  'event.source (string: salary payer)',
  'event.source_country (string: remittance source country)',
  'event.success (boolean: whether login succeeded)',
  'event.old_device_id (string: device before change)',
  'event.new_device_id (string: device after change)',
  'event.method (string: password reset method, e.g. SMS_OTP, CALL_CENTER)',
  'event.beneficiary.account_id (string: saved payee account)',
  'event.beneficiary.bank (string: saved payee bank)',
  'event.beneficiary.name (string: saved payee name)',
  'event.ref_seq (integer: earlier event seq for analyst verdict)',
  'event.verdict (string: FRAUD|LEGIT)'
];

const BUILTIN_FACT_CATALOG = [
  'account.balance (integer: available balance just before this event; money-out only)',
  'txn.hour (integer: Dhaka hour 0-23 when event happened; money-out only)',
  'txn.geo_is_home (boolean: geo equals customer.home_geo; money-out with geo)',
  'txn.amount_pct_of_monthly_avg (integer: floor(amount*100/max(1, avg_monthly_out)); money-out only)',
  'counterparty.is_new (boolean: transfer to a payee never paid before, first_seen is null; TRANSFER only)',
  'counterparty.first_seen_days (integer: calendar days in Dhaka since first paid payee; TRANSFER only)',
  'counterparty.confirmed_fraud (boolean: payee confirmed fraud by earlier FRAUD verdict; TRANSFER only)',
  'counterparty.mins_since_beneficiary_add (integer: full minutes since customer last added this payee as beneficiary; TRANSFER only)'
];

const FEATURE_CATALOG = [
  'f.agents_90m: distinct event.agent_id among earlier MFS_CASHOUT of same account_id in 90m [t-90, t], current counts, 0 if none',
  'f.bills_20m: count of earlier BILL_PAY of same account_id in 20m, current does not count, 0 if none',
  'f.card_cnt_5m: count of earlier CARD_TXN of same card_id in 5m, current does not count, 0 if none',
  'f.card_count_10m: count of earlier CARD_TXN of same card_id in 10m, current does not count, 0 if none',
  'f.card_txn_15m: count of earlier CARD_TXN of same card_id in 15m, current does not count, 0 if none',
  'f.card_30m: count of earlier CARD_TXN of same card_id in 30m, current does not count, 0 if none',
  'f.card_max_30m: max event.amount among earlier CARD_TXN of same card_id in 30m, current does not count, missing if none',
  'f.card_max_120m: max event.amount among earlier CARD_TXN of same card_id in 120m, current counts, missing if none',
  'f.small_card_10m: count of earlier CARD_TXN of same card_id with amount <= 100 in 10m, current does not count, 0 if none',
  'f.cash_count_60m: count of earlier MFS_CASHOUT of same customer.id in 60m, current does not count, 0 if none',
  'f.cash_max_45m: max event.amount among earlier MFS_CASHOUT of same account_id in 45m, current does not count, missing if none',
  'f.cashouts_10m: count of earlier MFS_CASHOUT of same account_id in 10m, current does not count, 0 if none',
  'f.cp_senders_30m: distinct event.account_id among earlier TRANSFER of same counterparty.account_id in 30m, current counts, 0 if none',
  'f.senders_15m: distinct event.account_id among earlier TRANSFER of same counterparty.account_id in 15m, current counts, 0 if none',
  'f.senders_to_cp_60m: distinct event.account_id among earlier TRANSFER of same counterparty.account_id in 60m, current counts, 0 if none',
  'f.payers_60m: distinct event.account_id among earlier TRANSFER of same counterparty.account_id in 60m, current does not count, 0 if none',
  'f.cust_amt_60m: sum of event.amount over earlier TRANSFER or LOGIN of same customer.id in 60m, current does not count, 0 if none',
  'f.dev_big_60m: count of earlier TRANSFER or MFS_CASHOUT of same device_id with amount >= 10000 in 60m, current does not count, 0 if none',
  'f.dev_fail_30m: count of earlier LOGIN of same device_id with success=false in 30m, current does not count, 0 if none',
  'f.dev_people_60m: distinct event.customer.id among earlier LOGIN or TRANSFER of same device_id in 60m, current does not count, 0 if none',
  'f.devices_60m: distinct event.device_id among earlier LOGIN of same customer.id in 60m, current does not count, 0 if none',
  'f.failed_25m: count of earlier LOGIN of same customer.id with success=false in 25m, current does not count, 0 if none',
  'f.failed_logins_20m: count of earlier LOGIN of same customer.id with success=false in 20m, current does not count, 0 if none',
  'f.failed_logins_30m: count of earlier LOGIN of same customer.id with success=false in 30m, current does not count, 0 if none',
  'f.failed_logins_45m: count of earlier LOGIN of same customer.id with success=false in 45m, current does not count, 0 if none',
  'f.failed_logins_60m: count of earlier LOGIN of same customer.id with success=false in 60m, current does not count, 0 if none',
  'f.last_memo: event.memo of latest earlier TRANSFER of same account_id, missing if none or no memo',
  'f.last_out_memo: event.memo of latest earlier TRANSFER or MFS_CASHOUT of same account_id, missing if none or no memo',
  'f.last_reset_method: event.method of latest earlier PASSWORD_RESET of same customer.id, missing if none or no method',
  'f.new_device: event.new_device_id of latest earlier DEVICE_CHANGE of same customer.id, missing if none or no new_device_id',
  'f.mins_since_device_change: whole minutes from latest earlier DEVICE_CHANGE of same customer.id, missing if none',
  'f.mins_since_fail: whole minutes from latest earlier LOGIN(success=false) of same customer.id, missing if none',
  'f.mins_since_login: whole minutes from latest earlier LOGIN(success=true) of same customer.id, missing if none',
  'f.mins_since_out: whole minutes from latest earlier outgoing payment (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id, missing if none',
  'f.mins_since_reset: whole minutes from latest earlier PASSWORD_RESET of same customer.id, missing if none',
  'f.mins_since_sim_swap: whole minutes from latest earlier SIM_SWAP of same customer.id, missing if none',
  'f.out_cnt_60m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 60m, current does not count, 0 if none',
  'f.out_count_10m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 10m, current does not count, 0 if none',
  'f.out_count_15m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 15m, current does not count, 0 if none',
  'f.out_count_20m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 20m, current does not count, 0 if none',
  'f.out_count_25m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 25m, current does not count, 0 if none',
  'f.out_count_30m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 30m, current does not count, 0 if none',
  'f.out_new_sum_90m: sum of event.amount over earlier TRANSFER of same account_id with counterparty.first_seen missing/null in 90m, current does not count, 0 if none',
  'f.out_sum_15m: sum of event.amount over earlier outgoing payments of same account_id in 15m, current does not count, 0 if none',
  'f.out_sum_30m: sum of event.amount over earlier outgoing payments of same account_id in 30m, current does not count, 0 if none',
  'f.out_sum_30m_inc: sum of event.amount over earlier outgoing payments of same account_id in 30m, current counts, 0 if none',
  'f.out_sum_60m: sum of event.amount over earlier outgoing payments of same account_id in 60m, current does not count, 0 if none',
  'f.out_sum_90m: sum of event.amount over earlier outgoing payments of same account_id in 90m, current does not count, 0 if none',
  'f.tr_max_60m: max event.amount among earlier TRANSFER of same account_id in 60m, current does not count, missing if none'
];

/**
 * Builds the deterministic prompt instructing the LLM to compile English rule texts
 * into the exact Night Watch Rule Language JSON format.
 */
export function buildPrompt(rules, options = {}) {
  const ruleList = Array.isArray(rules) ? rules : rules && Array.isArray(rules.rules) ? rules.rules : [rules];

  const inputPayload = ruleList.map((r) => ({
    id: r.id,
    text: r.text
  }));

  const sections = [
    'You are compiling Night Watch banking fraud rules from natural English into exact JSON.',
    'Output ONLY valid JSON matching this exact structure:',
    '{ "rules": [ { "id": string, "when": <condition>, "then": { "decision": "APPROVE"|"HOLD"|"DECLINE", "reason": <reason>, "freeze": boolean }, "stop": boolean } ] }',
    '',
    'CONDITION FORMS (maximum nesting depth 5):',
    '- Leaf: { "fact": <keyword>, "op": <operator>, "value": <value> }',
    '- All:  { "all": [ <condition>, ... ] }  (empty [] is always true)',
    '- Any:  { "any": [ <condition>, ... ] }  (empty [] is always false)',
    '- Not:  { "not": <condition> }',
    '',
    'OPERATORS:',
    '- eq, neq: exact JSON comparison (strings are case-sensitive, no trimming). Preserve explicit type wording such as "the number 1" -> 1 or "the string \\"7000\\"" -> "7000".',
    '- gt, gte, lt, lte: integer numeric comparison ("more than X" -> gt, "X or more"/"at least X" -> gte, "less than X" -> lt, "X or less"/"no more than X" -> lte).',
    '- in, not_in: value is an array ("is one of" -> in, "is none of" -> not_in, including single-element or empty lists).',
    '- contains_any: value is an array of strings ("contains any of these, ignoring case: ...").',
    '- is_missing: value is null ("is missing or null").',
    '',
    'OUTCOME WORDS:',
    '- decision: "approve it" -> "APPROVE", "hold it" -> "HOLD", "decline it" -> "DECLINE".',
    '- reason: "account takeover" -> "ACCOUNT_TAKEOVER", "mule activity" -> "MULE_ACTIVITY", "social engineering scam" -> "SOCIAL_ENGINEERING_SCAM", "card testing" -> "CARD_TESTING", "dormant reactivation" -> "DORMANT_REACTIVATION", "no fraud reason" -> "NONE".',
    '- freeze: true ONLY when "freeze the account" is stated on a DECLINE rule; otherwise false.',
    '- stop: true for "don\'t check any further rules", false for "keep checking the rest".',
    '',
    'CONVENTIONS:',
    '- Use ONLY keywords from the Keyword Table below. Do NOT invent new event.*, account.*, txn.*, counterparty.*, or f.* names or substitute a different time window.',
    '- If a rule explicitly mentions a concept or time window NOT in the Keyword Table, emit fact "unknown.<snake_case_name>" so it evaluates as missing.',
    '- Keep exact string literals from double quotes verbatim (case, spacing, Bangla).',
    '- When a rule says "it\'s a transfer" as a condition, use { "fact": "event.type", "op": "eq", "value": "TRANSFER" } unless implied solely by a transfer-only fact like counterparty.is_new; follow the official example below.',
    '',
    'OFFICIAL EXAMPLE (Night 0 R-2):',
    'Input:',
    JSON.stringify([
      {
        id: 'R-ATO-02',
        text: "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules."
      },
      {
        id: 'R-ATO-03',
        text: 'If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.'
      }
    ]),
    'Output:',
    JSON.stringify({
      rules: [
        {
          id: 'R-ATO-02',
          when: {
            all: [
              { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
              { fact: 'counterparty.is_new', op: 'eq', value: true },
              {
                any: [
                  { fact: 'event.amount', op: 'gte', value: 50000 },
                  { fact: 'f.out_count_10m', op: 'gte', value: 1 }
                ]
              }
            ]
          },
          then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
          stop: true
        },
        {
          id: 'R-ATO-03',
          when: {
            all: [
              { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
              { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 }
            ]
          },
          then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
          stop: false
        }
      ]
    }),
    '',
    'KEYWORD TABLE — EVENT TYPES:',
    ...EVENT_TYPE_CATALOG.map((line) => `- ${line}`),
    '',
    'KEYWORD TABLE — EVENT FIELDS:',
    ...EVENT_FIELD_CATALOG.map((line) => `- ${line}`),
    '',
    'KEYWORD TABLE — BUILT-IN FACTS:',
    ...BUILTIN_FACT_CATALOG.map((line) => `- ${line}`),
    '',
    'KEYWORD TABLE — FEATURES:',
    ...FEATURE_CATALOG.map((line) => `- ${line}`)
  ];

  if (Array.isArray(options.previousErrors) && options.previousErrors.length > 0) {
    sections.push('', 'FIX THESE VALIDATION ERRORS FROM YOUR PREVIOUS OUTPUT:', ...options.previousErrors.map((e) => `- ${e}`));
  }

  sections.push('', 'COMPILE THESE RULES:', JSON.stringify(inputPayload));

  return sections.join('\n');
}
