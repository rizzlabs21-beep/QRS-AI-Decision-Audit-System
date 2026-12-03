// Single AI model used for the decision workflow. Configured server-side only.
const LLM_URL = (process.env.LLM_URL || process.env.BASHTV_FREE_LLM_URL || '').replace(/\/$/, '');
const MODEL = process.env.LLM_MODEL || 'free';
// Time limits. One attempt may take ATTEMPT_MS; the whole call (including one retry) never exceeds TOTAL_MS.
const ATTEMPT_MS = Number(process.env.LLM_ATTEMPT_TIMEOUT_MS) || 150000;
const TOTAL_MS = Number(process.env.LLM_TOTAL_TIMEOUT_MS) || 240000;
const MIN_RETRY_MS = 30000; // do not start a retry with less time than this left

function token() { return process.env.LLM_API_KEY || process.env.API_REFRESH_TOKEN || ''; }

class ModelError extends Error {
  constructor(message, kind, transient = false) { super(message); this.kind = kind; this.transient = transient; }
}

// The timer covers the whole exchange, including reading the response body: a connection that
// sends headers and then stalls is aborted too.
async function chatJSON(messages, { maxTokens = 12000, timeoutMs = ATTEMPT_MS } = {}) {
  if (!LLM_URL) throw new ModelError('The QRS model is not configured on the server.', 'config');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res, text;
    try {
      res = await fetch(`${LLM_URL}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}` },
        body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature: 0.1, response_format: { type: 'json_object' } }),
      });
      text = await res.text();
    } catch (e) {
      if (e.name === 'AbortError') throw new ModelError(`The QRS model did not respond within ${Math.round(timeoutMs / 1000)} seconds.`, 'timeout', true);
      throw new ModelError(`Could not reach the QRS model (${e.message}).`, 'network', true);
    }
    if (!res.ok) throw new ModelError(`The QRS model request failed (HTTP ${res.status}).`, 'http', res.status === 429 || res.status >= 500);
    let body;
    try { body = JSON.parse(text); } catch { throw new ModelError('The QRS model returned an unreadable response.', 'invalid', true); }
    const choice = body.choices && body.choices[0];
    const content = choice && choice.message && choice.message.content;
    if (!content) throw new ModelError('The QRS model returned an empty response.', 'empty', true);
    return { content, model: body.model || MODEL, finish: choice.finish_reason };
  } finally { clearTimeout(timer); }
}

function extractJSON(s) {
  const t = s.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('No JSON object found');
}

// One attempt, plus at most one retry (after a transient failure or unparseable JSON) if enough time is left.
async function chatStructured(messages, opts = {}) {
  const deadline = Date.now() + (opts.totalMs || TOTAL_MS);
  const left = () => deadline - Date.now();
  const attempt = (msgs) => chatJSON(msgs, { ...opts, timeoutMs: Math.min(opts.timeoutMs || ATTEMPT_MS, Math.max(1000, left())) });
  let first;
  try { first = await attempt(messages); } catch (e) {
    if (!e.transient || left() < MIN_RETRY_MS) throw e;
    first = await attempt(messages);
  }
  try { return { data: extractJSON(first.content), model: first.model }; } catch {
    if (left() < MIN_RETRY_MS) throw new ModelError('The QRS model did not return a valid structured analysis, and there was not enough time left to ask again.', 'invalid');
    const retry = await attempt([...messages, { role: 'assistant', content: first.content.slice(0, 20000) }, { role: 'user', content: 'Your previous reply was not valid JSON (it may have been cut off). Reply again with ONLY one complete, valid JSON object following the schema. Be more concise.' }]);
    try { return { data: extractJSON(retry.content), model: retry.model }; } catch {
      throw new ModelError('The QRS model did not return a valid structured analysis.', 'invalid');
    }
  }
}

module.exports = { chatStructured, MODEL, ModelError, ATTEMPT_MS, TOTAL_MS };
