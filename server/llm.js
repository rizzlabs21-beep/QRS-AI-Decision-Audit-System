// Single AI model used for the decision workflow. Configured server-side only.
const LLM_URL = (process.env.LLM_URL || process.env.BASHTV_FREE_LLM_URL || '').replace(/\/$/, '');
const MODEL = process.env.LLM_MODEL || 'free';

function token() { return process.env.LLM_API_KEY || process.env.API_REFRESH_TOKEN || ''; }

async function chatJSON(messages, { maxTokens = 12000, timeoutMs = 180000 } = {}) {
  if (!LLM_URL) throw new Error('The QRS model is not configured on the server.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${LLM_URL}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}` },
      body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature: 0.1, response_format: { type: 'json_object' } }),
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'The QRS model did not respond in time.' : `Could not reach the QRS model: ${e.message}`);
  } finally { clearTimeout(timer); }
  const text = await res.text();
  if (!res.ok) throw new Error(`The QRS model request failed (HTTP ${res.status}).`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error('The QRS model returned an unreadable response.'); }
  const choice = body.choices && body.choices[0];
  const content = choice && choice.message && choice.message.content;
  if (!content) throw new Error('The QRS model returned an empty response.');
  return { content, model: body.model || MODEL, finish: choice.finish_reason };
}

function extractJSON(s) {
  const t = s.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('No JSON object found');
}

async function chatStructured(messages, opts) {
  const first = await chatJSON(messages, opts);
  try { return { data: extractJSON(first.content), model: first.model }; } catch {
    const retry = await chatJSON([...messages, { role: 'assistant', content: first.content.slice(0, 20000) }, { role: 'user', content: 'Your previous reply was not valid JSON (it may have been cut off). Reply again with ONLY one complete, valid JSON object following the schema. Be more concise.' }], opts);
    try { return { data: extractJSON(retry.content), model: retry.model }; } catch {
      throw new Error('The QRS model did not return a valid structured analysis.');
    }
  }
}

module.exports = { chatStructured, MODEL };
