// Gemini / Groq API integration interface.

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';

function parseJsonResponseText(rawText, providerName) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error(`${providerName} returned an empty response`);
  }
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`${providerName} returned invalid JSON: ${err.message}`);
  }
}

async function fetchJsonWithTimeout(url, init, timeoutMs, fetchFn, providerName) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      let detail = '';
      try {
        const text = await response.text();
        detail = text ? `: ${text.slice(0, 200)}` : '';
      } catch {
        detail = '';
      }
      throw new Error(`${providerName} API error HTTP ${response.status}${detail}`);
    }
    return await response.json();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`${providerName} request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Calls the Google Gemini generateContent API using GEMINI_API_KEY.
 */
export async function callGemini(prompt, options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Prompt must be a non-empty string');
  }

  const model = options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const payload = await fetchJsonWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }]
          }
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          thinkingConfig: {
            thinkingBudget: 0
          }
        }
      })
    },
    timeoutMs,
    fetchFn,
    'Gemini'
  );

  const text = payload?.candidates?.[0]?.content?.parts
    ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('');

  return parseJsonResponseText(text, 'Gemini');
}

/**
 * Calls the Groq OpenAI-compatible chat completions API using GROQ_API_KEY.
 */
export async function callGroq(prompt, options = {}) {
  const apiKey = options.apiKey ?? process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Prompt must be a non-empty string');
  }

  const model = options.model ?? process.env.GROQ_MODEL ?? DEFAULT_GROQ_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const url = 'https://api.groq.com/openai/v1/chat/completions';

  const payload = await fetchJsonWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'user',
            content: prompt
          }
        ]
      })
    },
    timeoutMs,
    fetchFn,
    'Groq'
  );

  const text = payload?.choices?.[0]?.message?.content;
  return parseJsonResponseText(text, 'Groq');
}
