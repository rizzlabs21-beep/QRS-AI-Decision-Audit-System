(() => {
'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- workspace key (scopes all data; not an account) ----------
let WS = localStorage.getItem('fde.ws');
function newKey() { const b = new Uint8Array(24); crypto.getRandomValues(b); return [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); }
if (!WS || !/^[a-f0-9]{48}$/.test(WS)) { WS = newKey(); localStorage.setItem('fde.ws', WS); }
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'x-workspace': WS, ...(opts.body && !(opts.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) } });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

// Active conversation: chatId is null for a new chat that has no messages yet.
// `current` (the inspector's decision) must always belong to chatId; chatTok/selTok discard late responses.
const state = { files: [], decisions: [], chats: [], messages: [], chatId: null, chatTok: 0, selTok: 0, running: null, current: null, pending: [], busy: false, cy: null, graphDirty: true };

// ---------- icons ----------
const P = {
  check: 'M5 12.5l4.5 4.5L19 7.5', x: 'M7 7l10 10M17 7L7 17', alert: 'M12 8v5m0 3.5v.01', q: 'M9.5 9a2.5 2.5 0 115 .5c0 1.5-2.5 2-2.5 3.5m0 3v.01', minus: 'M7 12h10', arrow: 'M5 12h14m-5-5l5 5-5 5',
  dots: 'M6 12h.01M12 12h.01M18 12h.01', doc: 'M7 3h7l5 5v13H7zM14 3v5h5', shield: 'M9 12l2 2 4-4M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z', chart: 'M4 19V9m5 10V5m5 14v-7m5 7V8', target: 'M12 21a9 9 0 100-18 9 9 0 000 18zm0-5a4 4 0 100-8 4 4 0 000 8z', link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
};
const ic = (n, s = 14, w = 2.2) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true"><path d="${P[n]}" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// ---------- status vocabulary ----------
const ST = {
  verified: ['Verified', 'ok'], verified_ocr: ['Verified (scan)', 'ok'], verified_weak: ['Located (weak)', 'warn'], user_provided: ['User-stated', 'user'], mismatch: ['Contradicted by source', 'bad'],
  not_found: ['Not found in source', 'gap'], unsourced: ['No source', 'gap'], model_knowledge: ['General knowledge', 'assume'], unreadable_source: ['Unreadable source', 'gap'], invalid_locator: ['Invalid locator', 'gap'],
  error: ['Incorrect', 'bad'], verified_arithmetic: ['Arithmetic ok · inputs unverified', 'warn'], computed: ['Computed by audit', 'ok'], cannot_verify: ['Could not recompute', 'gap'],
  supported: ['Supported', 'ok'], partially_supported: ['Partially supported', 'warn'], undermined: ['Undermined', 'warn'], contradicted: ['Contradicted', 'bad'], unverified: ['Unverified', 'gap'],
  forward_looking: ['Forward-looking', 'assume'], assumption: ['Assumption', 'assume'], refuted_assertion: ['User claim refuted', 'ok'], confirmed_assertion: ['User claim confirmed', 'ok'],
  satisfied: ['Satisfied', 'ok'], violated: ['Violated', 'bad'], cannot_evaluate: ['Cannot evaluate', 'gap'],
  consistent: ['Derivation consistent', 'ok'], inconsistent: ['Derivation inconsistent', 'bad'], derived_from_error: ['Derived from an error', 'warn'], no_derivation: ['No recorded derivation', 'gap'],
  document_verified: ['Document-verified', 'ok'], user_reported: ['User-reported', 'user'], disputed: ['Disputed', 'bad'],
};
const CLS_IC = { ok: 'check', bad: 'x', warn: 'alert', gap: 'q', user: 'minus', assume: 'minus' };
const stChip = (s) => { const [l, c] = ST[s] || [String(s || '').replace(/_/g, ' '), '']; return `<span class="chip ${c}" title="${h(l)}">${c && CLS_IC[c] ? ic(CLS_IC[c], 11, 2.6) : ''}<span class="cl">${h(l)}</span></span>`; };
const vClass = (v) => (v || '').split(' ')[0];
const V_COLOR = { Supported: '#5fa883', Partially: '#d1a24a', Contradicted: '#d9776b', Insufficient: '#8f8a80' };
const V_ICON = { Supported: 'check', Partially: 'alert', Contradicted: 'x', Insufficient: 'q' };
const verdictChip = (v) => `<span class="vchip ${vClass(v)}"><span class="vdot ${vClass(v)}"></span>${h(v)}</span>`;

function fmtNum(n, unit) {
  if (n === null || n === undefined || n === '' || Number.isNaN(n)) return '—';
  if (typeof n !== 'number') return h(n);
  const u = (unit || '').trim();
  if (u === '%') return `${n.toFixed(Math.abs(n) < 10 ? 2 : 1)}%`;
  const a = Math.abs(n);
  let s;
  if (a >= 1e9) s = `${(n / 1e9).toFixed(2)}bn`;
  else if (a >= 1e6) s = `${(n / 1e6).toFixed(2)}m`;
  else s = n.toLocaleString('en-US', { maximumFractionDigits: a >= 100 ? 0 : a >= 1 ? 2 : 4 });
  if (/^(usd|\$|us\$)$/i.test(u)) return n < 0 ? `−$${s.replace('-', '')}` : `$${s}`;
  if (/^(x|times)$/i.test(u)) return `${s}×`;
  if (u && !/^(ratio|number|count)$/i.test(u)) return `${s} ${h(u)}`;
  return s;
}
const pct = (x, d = 0) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(d)}%`);
const md = (s) => (window.marked && window.DOMPurify ? DOMPurify.sanitize(marked.parse(String(s || ''), { breaks: true })) : `<p>${h(s)}</p>`);
function fileType(name) {
  const e = (name.split('.').pop() || '').toLowerCase();
  if (e === 'pdf') return ['PDF', 'pdf'];
  if (['xlsx', 'xls', 'xlsm', 'ods'].includes(e)) return ['XLS', 'xls'];
  if (['csv', 'tsv'].includes(e)) return ['CSV', 'csv'];
  if (['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'bmp'].includes(e)) return ['IMG', 'img'];
  if (['docx', 'txt', 'md', 'json'].includes(e)) return [e.toUpperCase().slice(0, 4), 'doc'];
  return [e.toUpperCase().slice(0, 4) || '?', 'other'];
}
const fileIc = (name) => { const [t, c] = fileType(name); return `<span class="file-ic ${c}">${h(t)}</span>`; };
function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`; el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, 3800);
}

// ---------- side panel ----------
function renderFiles() {
  const ul = $('#file-list');
  $('#files-count').textContent = state.files.length || '';
  if (!state.files.length) { ul.innerHTML = '<li class="empty-small" style="cursor:default">No files yet. Upload statements, spreadsheets, CSVs, reports or scans.</li>'; return; }
  ul.innerHTML = state.files.map((f) => {
    const fails = (f.checks || []).filter((c) => !c.ok && c.severity !== 'info').length;
    const status = f.status === 'failed' ? '<span class="t-bad">Unreadable</span>' : f.status === 'partial' ? '<span class="t-warn">Partly read</span>' : f.ocr ? `<span>Scan · ${Math.round(f.ocr.mean_conf)}%</span>` : '<span>Read</span>';
    const checks = f.checks && f.checks.length ? `<span class="dotsep ${fails ? 't-bad' : 't-ok'}">${fails ? `${fails} issue${fails > 1 ? 's' : ''} found` : `${f.checks.length} checks passed`}</span>` : '';
    return `<li data-id="${f.id}" title="${h(f.issues.join(' '))}">${fileIc(f.name)}<div class="file-meta"><div class="file-name">${h(f.name)}</div><div class="file-sub">${status}${checks}</div></div></li>`;
  }).join('');
  $$('li[data-id]', ul).forEach((li) => li.onclick = () => openFile(li.dataset.id));
}

function renderDecisions() {
  const ul = $('#decision-list');
  $('#dec-count').textContent = state.decisions.length || '';
  if (!state.decisions.length) { ul.innerHTML = '<li class="empty-small">Audited analyses appear here.</li>'; return; }
  ul.innerHTML = state.decisions.map((d) => `<li data-id="${d.id}" class="${state.current && state.current.decision.id === d.id ? 'on' : ''}">
    <div class="dl-top"><span class="vdot ${vClass(d.verdict)}" title="${h(d.verdict)}"></span><span class="dl-id">D${d.seq}</span><span class="dl-v">${h(d.verdict)}</span><span class="dl-time">${ago(d.created_at)}</span>
      <button class="dl-more" data-more="${d.id}" aria-label="Options for D${d.seq}" title="Options">${ic('dots', 15, 2.6)}</button></div>
    <div class="dl-q">${h(d.question)}</div>
    ${d.outcomes || d.supersedes ? `<div class="dl-meta">${d.outcomes ? `<span class="${d.hits === d.outcomes ? 't-ok' : 't-bad'}">${d.hits}/${d.outcomes} outcome${d.outcomes > 1 ? 's' : ''} in range</span>` : ''}${d.supersedes ? '<span>revision</span>' : ''}</div>` : ''}</li>`).join('');
  $$('li[data-id]', ul).forEach((li) => li.onclick = (e) => { if (e.target.closest('.dl-more')) return; openDecision(li.dataset.id); setView('decision'); closeSide(); });
  $$('[data-more]', ul).forEach((b) => b.onclick = (e) => { e.stopPropagation(); openMenu(b, [['Open audit report', () => { openDecision(b.dataset.more); showTab('report'); setView('decision'); }], ['Delete decision…', () => deleteDecision(b.dataset.more), 'danger']]); });
}

// ---------- small menu + confirmation dialog ----------
function openMenu(anchor, items) {
  const m = $('#menu');
  m.innerHTML = items.map(([l, , cls], i) => `<button data-i="${i}" class="${cls || ''}">${h(l)}</button>`).join('');
  const r = anchor.getBoundingClientRect();
  m.hidden = false;
  m.style.top = `${Math.min(window.innerHeight - m.offsetHeight - 8, r.bottom + 4)}px`;
  m.style.left = `${Math.max(8, r.right - m.offsetWidth)}px`;
  $$('button', m).forEach((b) => b.onclick = () => { m.hidden = true; items[b.dataset.i][1](); });
  setTimeout(() => document.addEventListener('click', function off(e) { if (!m.contains(e.target)) { m.hidden = true; document.removeEventListener('click', off); } }), 0);
}
function confirmDialog(title, text, yes = 'Delete') {
  return new Promise((resolve) => {
    $('#confirm-title').textContent = title; $('#confirm-text').textContent = text; $('#confirm-yes').textContent = yes;
    $('#confirm').hidden = false; $('#confirm-no').focus();
    const done = (v) => { $('#confirm').hidden = true; $('#confirm-yes').onclick = $('#confirm-no').onclick = $('#confirm').onclick = null; resolve(v); };
    $('#confirm-yes').onclick = () => done(true);
    $('#confirm-no').onclick = () => done(false);
    $('#confirm').onclick = (e) => { if (e.target.id === 'confirm') done(false); };
  });
}
async function deleteDecision(id) {
  const d = state.decisions.find((x) => x.id === id);
  if (!d) return;
  if (state.busy) { toast('Wait for the running analysis to finish.'); return; }
  const ok = await confirmDialog(`Delete decision D${d.seq}?`, `This permanently removes the decision, its question and answer in the chat, its audit record and any outcomes reported against it. Track-record statistics are recalculated without it.`);
  if (!ok) return;
  try {
    await api(`/api/decisions/${id}`, { method: 'DELETE' });
    if (state.current && state.current.decision.id === id) clearInspector();
    await refreshLists();
    if (state.chatId) await reloadMessages();
    toast(`Decision D${d.seq} deleted`);
  } catch (e) { toast(`Could not delete: ${e.message}`, 'bad'); }
}

function sparkline(points, color, max = 1) {
  if (points.length < 2) return '';
  const w = 240, hgt = 60, pad = 5;
  const xs = (i) => pad + (i * (w - 2 * pad)) / (points.length - 1);
  const ys = (v) => hgt - pad - (Math.min(max, Math.max(0, v)) / max) * (hgt - 2 * pad);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${xs(i).toFixed(1)},${ys(p).toFixed(1)}`).join('');
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>${points.map((p, i) => `<circle cx="${xs(i)}" cy="${ys(p)}" r="2.6" fill="${color}"/>`).join('')}`;
}

async function renderTrack() {
  let r;
  try { r = await api('/api/reliability'); } catch { $('#track').innerHTML = '<div class="empty-small">Track record unavailable.</div>'; return; }
  const o = r.overall;
  if (!o.n) { $('#track').innerHTML = '<div class="empty-small">No outcomes yet. When a forecast resolves, tell the chat the actual figure to measure accuracy.</div>'; return; }
  const snaps = r.snapshots.filter((s) => s.category === 'all');
  const hr = snaps.map((s) => s.stats.hit_rate_posterior_mean);
  const mape = snaps.map((s) => s.stats.mape || 0);
  const mmax = Math.max(0.05, ...mape);
  $('#track').innerHTML = `<div class="tr-big"><b>${o.hits}/${o.n}</b><span class="muted">forecasts inside their range</span></div>
    <div class="tr-line">${o.sufficient ? `Estimated hit rate <b>${pct(o.hit_rate_posterior_mean)}</b> <span class="muted">(90%: ${pct(o.hit_rate_interval_90[0])}–${pct(o.hit_rate_interval_90[1])})</span>` : `<span class="muted">${r.rules.min_history - o.n} more outcome${r.rules.min_history - o.n > 1 ? 's' : ''} needed for an estimate</span>`}</div>
    <div class="tr-line muted">Mean abs. error ${pct(o.mape, 1)}${o.bias !== null ? ` · ${o.bias > 0 ? 'under' : 'over'}-forecasts by ${pct(Math.abs(o.bias), 1)}` : ''}</div>
    ${snaps.length > 1 ? `<svg viewBox="0 0 240 60" preserveAspectRatio="none" aria-label="Reliability after each outcome"><line x1="0" y1="55" x2="240" y2="55" stroke="#2b2c30"/>${sparkline(hr, '#5fa883')}${sparkline(mape, '#d9776b', mmax)}</svg><div class="tr-legend"><span><i style="background:#5fa883"></i>est. hit rate</span><span><i style="background:#d9776b"></i>abs. error</span><span>after each outcome</span></div>` : ''}
    ${r.categories.map((c) => `<div class="tr-cls"><b>${h(c.category.replace(/_/g, ' '))}</b><div class="muted">${c.hits}/${c.n} inside range${c.sufficient ? ` · est. ${pct(c.hit_rate_posterior_mean)}` : ''} · error ${pct(c.mape, 1)}</div></div>`).join('')}`;
}

function updateChatSub() {
  const nf = state.files.filter((f) => f.status !== 'failed').length;
  $('#chat-sub').textContent = `${nf} source${nf === 1 ? '' : 's'} · ${state.decisions.length} decision${state.decisions.length === 1 ? '' : 's'}`;
}

function setEngineStatus(text) {
  const busy = !!text;
  $('#engine-pill').classList.toggle('busy', busy);
  const off = !busy && state.engineInfo && !state.engineInfo.model_configured;
  $('#engine-pill').classList.toggle('off', !!off);
  $('#engine-pill-text').textContent = busy ? text : off ? 'QRS model not configured' : 'Engine ready';
  $('#engine-pill').title = state.engineInfo ? `QRS model ${state.engineInfo.model_configured ? 'configured' : 'not configured'} · text recognition for scans ${state.engineInfo.ocr ? 'available' : 'unavailable'}` : '';
}

// ---------- chat ----------
function renderThread() {
  const t = $('#thread');
  const run = state.running && state.running.chatId === state.chatId ? state.running : null;
  const msgs = state.messages.slice();
  if (run && run.userMsg.content && !msgs.some((m) => m.role === 'user' && m.content === run.userMsg.content && m.created_at >= run.since)) msgs.push(run.userMsg);
  if (run && run.result && !msgs.some((m) => m.id && m.id === run.result.id)) msgs.push(run.result);
  $('#chat').classList.toggle('empty', !msgs.length && !run);
  if (run && run.proc && run.proc.el.parentNode === t) run.proc.el.remove();
  if (!msgs.length && !run) {
    t.innerHTML = `<div class="thread-empty"><p>Ask a financial question, or attach statements, spreadsheets, reports or scans to analyse.</p><p class="formats">PDF (including scans) · images · Excel · CSV · Word · text — up to 25 MB each</p></div>`;
    return;
  }
  t.innerHTML = msgs.map(renderMsg).join('');
  bindMsg(t);
  if (run && run.proc && !run.result) run.proc.mount();
  t.scrollTop = t.scrollHeight;
}

const AV = '<div class="av" aria-hidden="true">U</div>';
function renderMsg(m) {
  if (m.role === 'user') {
    const files = (m.meta && m.meta.files || []).map((id) => state.files.find((f) => f.id === id)).filter(Boolean);
    return `<div class="msg user">${files.length ? `<div class="msg-files">${files.map((f) => `<span class="att">${fileIc(f.name)}<span class="n">${h(f.name)}</span></span>`).join('')}</div>` : ''}<div class="bubble">${h(m.content)}</div>${m.created_at ? `<div class="time">${clock(m.created_at)}</div>` : ''}</div>`;
  }
  const meta = m.meta || {};
  let extra = '';
  if (meta.audit_error) extra += `<div class="item bad" style="margin-top:10px">${h(meta.audit_error)}</div>`;
  if (meta.unaudited_figures && meta.unaudited_figures.length) extra += `<div class="item warn" style="margin-top:10px">Figures in this reply that are not linked to recorded evidence: ${meta.unaudited_figures.map(h).join(', ')}</div>`;
  if (meta.outcomes) extra += meta.outcomes.map(outcomeCard).join('');
  if (meta.decision) extra += decisionCard(meta.decision);
  return `<div class="msg assistant">${AV}<div class="body"><div class="bubble ${meta.kind === 'error' ? 'err' : ''}">${md(m.content)}${extra}</div>${m.created_at ? `<div class="time">${clock(m.created_at)}</div>` : ''}</div></div>`;
}

function decisionCard(d) {
  const ev = d.evidence, s = d.stats;
  const empty = !s.chain_facts && !s.calcs;
  const stat = (cls, icn, txt) => `<span class="stat ${cls}">${ic(icn, 12, 2.6)}${txt}</span>`;
  const stats = empty ? '' : `<div class="stats">
    ${stat(s.verified_facts === s.chain_facts ? 'ok' : s.verified_facts + s.user_facts === s.chain_facts ? '' : 'warn', 'doc', s.user_facts ? `<b>${s.verified_facts + s.user_facts}/${s.chain_facts}</b> facts traced (${s.user_facts} user-stated)` : `<b>${s.verified_facts}/${s.chain_facts}</b> facts verified in sources`)}
    ${s.calcs ? stat(s.calc_errors ? 'bad' : 'ok', 'check', `<b>${s.calcs_verified}/${s.calcs}</b> calculations reproduced`) : ''}
    ${stat(d.contradictions ? 'bad' : '', 'alert', `<b>${d.contradictions}</b> contradiction${d.contradictions === 1 ? '' : 's'}`)}
    ${stat(d.errors ? 'bad' : '', 'x', `<b>${d.errors}</b> error${d.errors === 1 ? '' : 's'}`)}</div>`;
  return `<div class="dcard" style="--vc:${V_COLOR[vClass(d.verdict)]}"><div class="dcard-head"><span class="did">Decision D${d.seq}</span>${verdictChip(d.verdict)}<span class="sp"></span>
      ${d.calibrated_level && d.calibrated_level !== ev.level ? `<span class="chip warn" title="Adjusted using past outcomes">History-adjusted: ${h(d.calibrated_level)}</span>` : ''}</div>
    <div class="dcard-body">
      ${empty ? '<div class="muted" style="font-size:12.5px">No evidence was available to analyse, so no conclusion could be verified.</div>' : ''}
      ${ev.estimable ? `<div class="meter"><span>Evidence support</span><div class="bar lv-${ev.level.split(' ')[0]}"><i style="width:${ev.score}%"></i></div><b>${h(ev.level)} · ${ev.score}</b></div>` : empty ? '' : '<div class="meter muted">Evidence support could not be estimated.</div>'}
      ${stats}
      ${d.key_figures.length ? `<div class="tbl"><table class="fig compact"><thead><tr><th>Figure</th><th class="num">Stated</th><th class="num">Recomputed</th><th>Check</th></tr></thead><tbody>${d.key_figures.map((k) => `<tr><td>${h(k.label)}</td><td class="num">${fmtNum(k.claimed, k.unit)}</td><td class="num">${fmtNum(k.recomputed, k.unit)}</td><td>${stChip(k.status)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${d.predictions.length ? `<dl class="kv">${d.predictions.map((p) => `<dt>${h(p.id)}</dt><dd>${h(p.target)}: <b>${fmtNum(p.value, p.unit)}</b>${p.low !== null && p.low !== undefined ? ` <span class="muted">(${fmtNum(p.low, p.unit)} – ${fmtNum(p.high, p.unit)})</span>` : ''}</dd>`).join('')}</dl>` : ''}
    </div>
    <div class="dcard-foot"><button class="btn sm" data-open="${d.id}" data-tab="report">Open audit report</button><button class="btn sm ghost" data-open="${d.id}" data-tab="graph">Evidence graph</button><button class="btn sm ghost" data-open="${d.id}" data-tab="trace">Trace</button></div></div>`;
}

function rangeViz(c, unit) {
  const vals = [c.low, c.high, c.predicted, c.actual].filter((v) => typeof v === 'number');
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || Math.abs(hi) * 0.1 || 1;
  const a = lo - span * 0.15, b = hi + span * 0.15;
  const X = (v) => (((v - a) / (b - a)) * 100);
  const col = c.hit ? '#5fa883' : '#d9776b';
  return `<div class="pv"><svg viewBox="0 0 100 30" preserveAspectRatio="none">
    <rect x="0" y="13" width="100" height="4" rx="2" fill="#2b2c30"/>
    ${typeof c.low === 'number' ? `<rect x="${X(c.low).toFixed(2)}" y="10" width="${(X(c.high) - X(c.low)).toFixed(2)}" height="10" rx="3" fill="rgba(95,168,131,.35)"/>` : ''}
    <rect x="${(X(c.predicted) - 0.4).toFixed(2)}" y="7" width="0.8" height="16" fill="#ece6da"/>
    <rect x="${(X(c.actual) - 0.6).toFixed(2)}" y="3" width="1.2" height="24" rx=".5" fill="${col}"/>
  </svg><div class="pv-leg"><span><span style="color:#ece6da">■</span> forecast ${fmtNum(c.predicted, unit)}${typeof c.low === 'number' ? ` (${fmtNum(c.low, unit)}–${fmtNum(c.high, unit)})` : ''}</span><span><span style="color:${col}">■</span> actual ${fmtNum(c.actual, unit)}</span></div></div>`;
}

function outcomeCard(o) {
  if (!o.ok) return `<div class="item gap" style="margin-top:10px"><b>Outcome not recorded.</b> ${h(o.error)}</div>`;
  const c = o.comparison, r = o.reliability;
  const att = c.attribution || {};
  return `<div class="dcard" style="--vc:${c.hit ? '#5fa883' : '#d9776b'}"><div class="dcard-head"><span class="did">Outcome · D${o.decision_seq} ${h(o.prediction.id)}</span><span class="chip ${c.hit ? 'ok' : 'bad'}">${ic(c.hit ? 'check' : 'x', 11, 2.6)}${c.hit ? 'Inside range' : 'Outside range'}</span>${stChip(o.verification)}${o.replaced_previous ? '<span class="chip">replaces earlier report</span>' : ''}</div>
    <div class="dcard-body"><div style="font-size:12.5px;font-weight:500">${h(o.prediction.target)}</div>${rangeViz(c, o.prediction.unit)}
      <dl class="kv"><dt>Error</dt><dd><b>${fmtNum(c.error, o.prediction.unit)}</b> (${c.pct_error !== null ? (c.pct_error * 100).toFixed(1) + '%' : '—'} of actual)${c.direction_correct !== null ? ` · direction ${c.direction_correct ? 'correct' : 'wrong'}` : ''}</dd>
      ${c.audit_corrected_prediction !== undefined ? `<dt>Audit-corrected</dt><dd>${fmtNum(c.audit_corrected_prediction, o.prediction.unit)} → error ${(c.audit_corrected_pct_error * 100).toFixed(1)}%</dd>` : ''}
      <dt>Reliability</dt><dd>${h(r.change)}</dd></dl>
      ${(att.established || []).map((x) => `<div class="item bad"><b>Established error:</b> ${h(x)}</div>`).join('')}
      ${(att.possible || []).length ? `<div>${(att.possible || []).map((x) => `<div class="item warn">${h(x)}</div>`).join('')}</div>` : ''}
      ${att.note ? `<div class="note" style="margin-top:0">${h(att.note)}</div>` : ''}
    </div><div class="dcard-foot"><button class="btn sm" data-open="${o.decision_id}" data-tab="report">${ic('shield', 13)}Open D${o.decision_seq}</button></div></div>`;
}

function bindMsg(root) {
  $$('[data-open]', root).forEach((b) => b.onclick = async () => { await selectDecision(b.dataset.open); showTab(b.dataset.tab); setView('decision'); });
}

function renderAttachRow() {
  const failed = state.pending.filter((f) => f.status === 'failed');
  $('#attach-row').innerHTML = state.pending.map((f, i) => {
    const up = f.uploading;
    const st = up ? '<span class="att-st muted">reading…</span>' : f.status === 'failed' ? '<span class="att-st t-bad">unreadable</span>' : f.status === 'partial' ? '<span class="att-st t-warn">partly read</span>' : f.ocr ? `<span class="att-st t-ok">scan · ${Math.round(f.ocr.mean_conf)}%</span>` : '<span class="att-st t-ok">read</span>';
    return `<span class="att" title="${h((f.issues || []).join(' '))}">${fileIc(f.name)}<span class="n">${h(f.name)}</span>${st}${up ? '' : `<button type="button" data-rm="${i}" aria-label="Remove from message">✕</button>`}</span>`;
  }).join('') + (failed.length ? `<div class="att-err">${failed.map((f) => `<b>${h(f.name)}:</b> ${h(f.issues.join(' '))}`).join('<br>')}</div>` : '');
  $$('[data-rm]').forEach((b) => b.onclick = () => { state.pending.splice(Number(b.dataset.rm), 1); renderAttachRow(); });
  $('#compose-hint').textContent = state.pending.some((p) => p.uploading) ? 'Reading files…' : '';
}

// ======================================================================
// Sequential processing view. Each stage is shown only after the server
// reports it has started; check results come from the server's own events.
// ======================================================================
const PSTAGES = [['sources', 'Sources'], ['analysis', 'QRS analysis'], ['audit', 'Independent audit'], ['verdict', 'Verdict']];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
const STATE_LBL = { pending: 'Pending', running: 'Running', passed: 'Passed', failed: 'Failed', issues: 'Issues found', na: 'Not applicable' };

class Proc {
  constructor(mode) {
    this.mode = mode; // 'upload' | 'analysis'
    this.m = { stage: null, ctx: null, auditRun: false, audit: null, outRun: false, out: null, confRun: false, conf: null, recordRun: false, recorded: false, failed: null, skipped: new Set(), uploads: [] };
    this.t0 = Date.now(); this.stageT = Date.now();
    this.el = document.createElement('div');
    this.el.className = 'proc';
    this.el.innerHTML = `<div class="proc-rail"></div><div class="proc-main"><div class="proc-vis"><div class="proc-fallback"><i></i><i></i></div></div><div class="proc-info"></div></div>`;
    if (state.stage3d) { $('.proc-vis', this.el).appendChild(state.stage3dEl); $('.proc-fallback', this.el).remove(); }
    this.timer = setInterval(() => this.render(), 250);
  }
  mount() { const t = $('#thread'); t.onscroll = () => { this.stick = t.scrollHeight - t.scrollTop - t.clientHeight < 80; }; $('.thread-empty', t)?.remove(); $('#chat').classList.remove('empty'); t.appendChild(this.el); t.scrollTop = t.scrollHeight; }
  go(stage) { if (this.m.stage !== stage) { this.m.stage = stage; this.stageT = Date.now(); this.el.dataset.stage = stage; } this.render(); }
  apply(ev) {
    const m = this.m, d = ev.d || {};
    switch (ev.s) {
      case 'context': m.ctx = d; this.go('sources'); break;
      case 'model': this.go('analysis'); break;
      case 'outcomes': m.outRun = true; this.go('audit'); break;
      case 'outcomes_result': m.out = d; break;
      case 'audit': m.auditRun = true; this.go('audit'); break;
      case 'audit_result': m.audit = d; break;
      case 'audit_failed': m.failed = { stage: 'audit', error: d.error }; break;
      case 'confidence': m.confRun = true; break;
      case 'confidence_result': m.conf = d; break;
      case 'record': m.recordRun = true; break;
    }
    this.render();
  }
  rows() {
    const m = this.m;
    if (this.mode === 'upload') return m.uploads.map((f) => [f.name, f.uploading ? 'running' : f.status === 'failed' ? 'failed' : f.status === 'partial' ? 'issues' : 'passed', f.uploading ? (/\.(pdf|png|jpe?g|tiff?|webp|bmp)$/i.test(f.name) ? 'extracting text and tables; scans use text recognition' : 'extracting figures') : f.status === 'failed' ? (f.issues || [])[0] || 'could not be read' : `${f.ocr ? `read from scan, ${Math.round(f.ocr.mean_conf)}% confidence` : 'figures extracted with locations'}${f.checks && f.checks.length ? ` · ${f.checks.filter((c) => c.ok).length}/${f.checks.length} integrity checks passed` : ''}`]);
    if (m.stage === 'sources') {
      const c = m.ctx || {}, n = (c.sources || []).length;
      return [
        ['Source documents', n ? (c.readable ? 'passed' : 'failed') : 'na', n ? `${c.readable} of ${n} readable${c.sources.some((s) => s.ocr) ? ' · includes scanned documents' : ''}` : 'no files — using figures stated in your message'],
        ['Integrity checks', (c.checks_passed || 0) + (c.checks_failed || 0) ? (c.checks_failed ? 'issues' : 'passed') : 'na', (c.checks_passed || 0) + (c.checks_failed || 0) ? `${c.checks_passed} passed · ${c.checks_failed} failed (computed from the files)` : 'no checks applicable'],
        ['Earlier decisions', c.prior_decisions ? 'passed' : 'na', c.prior_decisions ? `${c.prior_decisions} available as context` : 'none in this workspace'],
        ['Preparing evidence for the model', 'running', 'building the analysis request'],
      ];
    }
    if (m.stage === 'analysis') return [['Structured analysis', m.failed ? 'failed' : 'running', m.failed ? m.failed.error : 'facts with source locators, calculations, claims, assumptions and a conclusion']];
    if (m.stage === 'audit' || m.stage === 'verdict') {
      const a = m.audit, R = [];
      if (m.outRun) R.push(['Outcome comparison', m.out ? (m.out.rejected && !m.out.recorded ? 'failed' : 'passed') : 'running', m.out ? `${m.out.recorded} recorded${m.out.rejected ? ` · ${m.out.rejected} rejected` : ''}${m.out.recorded ? ` · ${m.out.hits} inside predicted range` : ''}` : 'matching reported actuals to earlier predictions']);
      if (m.auditRun || !m.outRun) {
        const af = m.failed && m.failed.stage === 'audit';
        const run = (desc) => (af ? ['failed', m.failed.error] : a ? null : [m.auditRun ? 'running' : 'pending', desc]);
        const tr = run('re-reading each cited cell, page and line') || (a.tracing.total ? [a.tracing.mismatched ? 'failed' : a.tracing.verified + a.tracing.user === a.tracing.total ? 'passed' : 'issues', `${a.tracing.verified}/${a.tracing.total} facts verified in sources${a.tracing.user ? ` · ${a.tracing.user} user-stated` : ''}${a.tracing.mismatched ? ` · ${a.tracing.mismatched} contradicted by source` : ''}`] : ['na', 'no facts cited']);
        const ca = run('recomputing every calculation independently') || (a.calcs.total ? [a.calcs.errors ? 'failed' : a.calcs.reproduced === a.calcs.total ? 'passed' : 'issues', `${a.calcs.reproduced}/${a.calcs.total} reproduced${a.calcs.errors ? ` · ${a.calcs.errors} incorrect` : ''}`] : ['na', 'no calculations in the analysis']);
        const co = run('comparing figures across sources and claims') || [a.contradictions.found ? 'failed' : 'passed', a.contradictions.found ? `${a.contradictions.found} found` : 'none found'];
        const mi = run('checking what the conclusion depends on') || [a.missing.high ? 'issues' : a.missing.total ? 'issues' : 'passed', a.missing.total ? `${a.missing.total} item${a.missing.total > 1 ? 's' : ''} flagged${a.missing.high ? ` · ${a.missing.high} high materiality` : ''}` : 'nothing material missing'];
        R.push(['Evidence tracing', ...tr], ['Calculation verification', ...ca], ['Contradiction detection', ...co], ['Missing-information assessment', ...mi]);
        if (m.auditRun && !af) {
          R.push(['Evidence-support scoring', m.conf ? 'passed' : m.confRun ? 'running' : 'pending', m.conf ? (m.conf.estimable ? `${m.conf.level} · ${m.conf.score}/100` : 'not estimable from this evidence') : 'rule-based, independent of the model']);
          R.push(['Decision record', m.recorded ? 'passed' : m.recordRun ? 'running' : 'pending', m.recorded ? 'saved' : 'append-only record with trace']);
        }
      }
      return R;
    }
    return [];
  }
  info() {
    const m = this.m, el = Date.now() - this.stageT;
    if (this.mode === 'upload') {
      const busy = m.uploads.some((f) => f.uploading);
      return { k: 'Stage 1', h: 'Sources', p: busy ? `Reading ${m.uploads.length} uploaded document${m.uploads.length > 1 ? 's' : ''} and extracting financial information.` : 'Sources are ready. They are now available to every analysis in this workspace.', t: busy ? secs(el) : '' };
    }
    if (m.stage === 'sources') return { k: 'Stage 1 of 4', h: 'Sources', p: 'Identifying the available evidence and preparing it for analysis.', t: secs(el) };
    if (m.stage === 'analysis') return m.failed ? { k: 'Stage 2 of 4', h: 'QRS analysis failed', p: 'The model did not return a usable analysis, so nothing was audited or recorded.', t: '' } : { k: 'Stage 2 of 4', h: 'QRS analysis', p: 'The QRS model is reading the evidence and drafting a structured analysis. Its answer is not trusted until the audit has checked it.', t: secs(el) };
    if (m.stage === 'audit') return m.failed ? { k: 'Stage 3 of 4', h: 'Audit could not run', p: 'The answer is shown unaudited and no decision was recorded.', t: '' } : { k: 'Stage 3 of 4', h: 'Independent audit', p: 'Deterministic checks re-read the sources and recompute the model’s figures. The model is not asked to check itself.', t: secs(el) };
    if (m.stage === 'verdict') return this.verdictInfo;
    return { k: '', h: 'Starting', p: 'Sending your question to the engine.', t: secs(Date.now() - this.t0) };
  }
  render() {
    const m = this.m;
    const order = PSTAGES.map(([k]) => k);
    const cur = order.indexOf(m.stage);
    $('.proc-rail', this.el).innerHTML = this.mode === 'upload' ? '' : PSTAGES.map(([k, l], i) => {
      const st = m.failed && m.failed.stage === k ? 'fail' : m.skipped.has(k) ? 'skip' : i < cur ? 'done' : i === cur ? 'now' : '';
      return `<span class="ps ${st}"><i>${st === 'done' ? ic('check', 9, 3.4) : st === 'fail' ? ic('x', 9, 3.4) : i + 1}</i>${l}</span>`;
    }).join('<b></b>');
    const inf = this.info();
    const rows = this.rows();
    $('.proc-info', this.el).innerHTML = `<div class="proc-k">${h(inf.k)}${inf.t ? `<span class="proc-t">${inf.t}</span>` : ''}</div><h4>${inf.h}</h4><p>${inf.p}</p>
      ${inf.extra || ''}
      ${rows.length ? `<ul class="checks">${rows.map(([l, s, d]) => `<li class="${s}"><span class="cs">${s === 'passed' ? ic('check', 10, 3.2) : s === 'failed' ? ic('x', 10, 3.2) : s === 'issues' ? ic('alert', 10, 3.2) : ''}</span><span class="cl">${h(l)}<small>${h(d)}</small></span><span class="cst">${STATE_LBL[s]}</span></li>`).join('')}</ul>` : ''}`;
    if (state.stage3d && $('.proc-vis', this.el).contains(state.stage3dEl)) {
      if (this.mode === 'upload' || m.stage === 'sources') {
        const files = this.mode === 'upload' ? m.uploads.map((f) => ({ status: f.uploading ? 'pending' : f.status })) : (m.ctx && m.ctx.sources || []).map((s) => ({ status: s.status }));
        const sig = JSON.stringify(files);
        if (sig !== this.fsig) { this.fsig = sig; state.stage3d.setFiles(files); }
      }
      state.stage3d.show(this.mode === 'upload' ? 'sources' : m.stage || 'sources', { failed: !!(m.failed && m.failed.stage === m.stage), verdict: this.verdict });
    }
    this.el.classList.toggle('failed', !!(m.failed && m.failed.stage === m.stage));
    const t = $('#thread');
    if (t && this.el.isConnected && (this.stick ?? true)) t.scrollTop = t.scrollHeight;
  }
  finishVerdict(meta) {
    const m = this.m;
    m.recorded = !!meta.decision;
    if (meta.kind === 'error') { m.failed = { stage: 'analysis', error: meta.error || 'The model request failed.' }; this.go('analysis'); return false; }
    if (m.failed) { this.render(); return false; }
    if (!m.auditRun && !m.outRun) { m.skipped.add('audit'); }
    const d = meta.decision;
    if (d) {
      this.verdict = d.verdict;
      const ev = d.evidence;
      this.verdictInfo = { k: 'Stage 4 of 4', h: `<span class="vh ${vClass(d.verdict)}">${h(d.verdict)}</span>`, p: `Decision D${d.seq} recorded.`, t: secs(Date.now() - this.t0),
        extra: `<div class="vrow">${ev.estimable ? `<div><span>Evidence support</span><b>${h(ev.level)} · ${ev.score}/100</b><div class="bar lv-${ev.level.split(' ')[0]}"><i style="width:${ev.score}%"></i></div></div>` : '<div><span>Evidence support</span><b>Not estimable</b></div>'}${d.calibrated_level && d.calibrated_level !== ev.level ? `<div><span>History-adjusted</span><b>${h(d.calibrated_level)}</b></div>` : ''}</div>` };
    } else if (meta.outcomes && meta.outcomes.length) {
      const ok = meta.outcomes.filter((o) => o.ok);
      this.verdictInfo = { k: 'Result', h: ok.length ? `${ok.length} outcome${ok.length > 1 ? 's' : ''} recorded` : 'Outcome not recorded', p: ok.length ? ok.map((o) => `D${o.decision_seq} ${o.prediction.id}: ${o.comparison.hit ? 'inside' : 'outside'} the predicted range`).join(' · ') : (meta.outcomes[0].error || ''), t: secs(Date.now() - this.t0) };
    } else {
      m.skipped.add('audit');
      this.verdictInfo = { k: 'Result', h: 'No decision to audit', p: 'This was a general answer without a financial conclusion, so no audit verdict applies. Any figures in it that are not linked to evidence are flagged.', t: secs(Date.now() - this.t0) };
    }
    this.go('verdict');
    return true;
  }
  dispose() { clearInterval(this.timer); $('#thread').onscroll = null; if (state.stage3dEl && this.el.contains(state.stage3dEl)) state.stage3dEl.remove(); }
}

async function uploadFiles(list) {
  const arr = [...list];
  if (!arr.length) return;
  if (state.busy) { toast('Wait for the running analysis to finish.'); return; }
  const placeholders = arr.map((f) => ({ name: f.name, uploading: true }));
  state.pending.push(...placeholders);
  renderAttachRow();
  const proc = new Proc('upload');
  proc.m.uploads = placeholders.map((p) => ({ ...p }));
  proc.mount(); proc.go('sources'); setEngineStatus('Reading sources');
  const fd = new FormData();
  arr.forEach((f) => fd.append('files', f));
  try {
    const r = await api('/api/files', { method: 'POST', body: fd });
    state.pending = state.pending.filter((p) => !placeholders.includes(p)).concat(r.files);
    proc.m.uploads = r.files; proc.render();
    state.files = (await api('/api/files')).files;
    renderFiles(); updateChatSub();
    const ok = r.files.filter((f) => f.status !== 'failed').length;
    if (ok < r.files.length) toast(`${r.files.length - ok} file${r.files.length - ok > 1 ? 's' : ''} could not be read`, 'bad');
  } catch (e) {
    state.pending = state.pending.filter((p) => !placeholders.includes(p)).concat(arr.map((f) => ({ name: f.name, status: 'failed', issues: [e.message] })));
    proc.m.uploads = arr.map((f) => ({ name: f.name, status: 'failed', issues: [e.message] })); proc.render();
  }
  renderAttachRow(); setEngineStatus(null);
  await sleep(2200);
  proc.el.classList.add('leaving'); await sleep(350);
  proc.dispose(); proc.el.remove();
  if (!state.messages.length) renderThread();
}

function autosize() { const t = $('#input'); t.style.height = 'auto'; t.style.height = Math.min(200, Math.max(52, t.scrollHeight)) + 'px'; }

const STATUS_TEXT = { context: 'Reading sources', model: 'QRS analysis running', outcomes: 'Comparing outcomes', audit: 'Auditing', confidence: 'Auditing', record: 'Saving record' };
async function send(e) {
  e && e.preventDefault();
  const text = $('#input').value.trim();
  if (!text || state.busy) return;
  if (state.pending.some((p) => p.uploading)) { toast('Wait for the files to finish reading.'); return; }
  const fileIds = state.pending.filter((p) => p.id && p.status !== 'failed').map((p) => p.id);
  const fromChat = state.chatId;
  state.busy = true; $('#send').disabled = true;
  const userMsg = { role: 'user', content: text, meta: { files: fileIds }, created_at: new Date().toISOString() };
  const run = { chatId: fromChat, userMsg, since: new Date(Date.now() - 60000).toISOString(), proc: new Proc('analysis'), result: null };
  state.running = run; renderChats();
  state.pending = []; renderAttachRow();
  $('#input').value = ''; autosize();
  // a new analysis replaces whatever the inspector showed for this chat until its own decision exists
  clearInspector();
  renderThread();
  try {
    setEngineStatus('Starting');
    const r = await api('/api/chat', { method: 'POST', body: JSON.stringify({ text, file_ids: fileIds, chat_id: fromChat }) });
    run.chatId = r.chat_id;
    if (state.chatId === fromChat) setActiveChat(r.chat_id); // the new chat now exists on the server
    await runJob(r.job, run);
  } catch (err) {
    await failRun(run, err);
  }
}

// Follow one server job to completion. Everything chat-specific is applied only if that chat is still active.
async function runJob(jobId, run) {
  const proc = run.proc;
  let msg = null;
  try {
    let shown = 0, r = { stages: [], done: false };
    let lastShow = 0;
    for (;;) {
      if (shown < r.stages.length) {
        const ev = r.stages[shown];
        const isStage = ['context', 'model', 'outcomes', 'audit'].includes(ev.s);
        const wait = (isStage ? 900 : 380) - (Date.now() - lastShow);
        if (wait > 0 && shown > 0) await sleep(wait);
        proc.apply(ev); lastShow = Date.now(); shown++;
        if (STATUS_TEXT[ev.s]) setEngineStatus(STATUS_TEXT[ev.s]);
        continue;
      }
      if (r.done) break;
      await sleep(600);
      r = await api(`/api/jobs/${jobId}`);
    }
    if (r.error) throw new Error(r.error);
    msg = r.result.message;
    msg.created_at = msg.created_at || new Date().toISOString();
    const meta = msg.meta || {};
    proc.m.recorded = !!meta.decision; proc.render();
    await sleep(Math.max(0, 450 - (Date.now() - lastShow)));
    const okFinish = proc.finishVerdict(meta);
    setEngineStatus(null);
    await refreshLists();
    const target = meta.decision ? meta.decision.id : meta.outcomes && meta.outcomes.find((o) => o.ok) ? meta.outcomes.find((o) => o.ok).decision_id : null;
    if (state.chatId === run.chatId) {
      if (meta.decision) { selectDecision(meta.decision.id); if ($('#app').dataset.view === 'chat' && matchMedia('(max-width: 900px)').matches) $('#nav-dot').hidden = false; }
      else if (target) openDecision(target); // outcome report: show the decision it updated
    } else toast(meta.decision ? `Decision D${meta.decision.seq} is ready in another chat.` : 'The analysis in another chat has finished.');
    await sleep(okFinish ? 2600 : 3600);
  } catch (err) {
    return failRun(run, err);
  }
  await endRun(run, msg);
}
async function failRun(run, err) {
  const proc = run.proc;
  if (!proc.m.failed) { proc.m.failed = { stage: proc.m.stage || 'sources', error: err.message }; proc.render(); }
  await sleep(2500);
  await endRun(run, { role: 'assistant', content: `The request failed: ${err.message}`, meta: { kind: 'error' }, created_at: new Date().toISOString() });
}
async function endRun(run, msg) {
  run.proc.el.classList.add('leaving'); await sleep(300);
  run.proc.dispose(); run.proc.el.remove();
  run.result = msg;
  if (state.running === run) state.running = null;
  if (!state.current) updateInspectorEmpty();
  state.busy = false; $('#send').disabled = false; setEngineStatus(null);
  if (state.chatId === run.chatId) {
    if (run.chatId) await reloadMessages(); // authoritative copy from the server
    if (state.chatId === run.chatId && msg && !state.messages.some((m) => m.id && m.id === msg.id)) {
      if (run.userMsg.content && !state.messages.some((m) => m.role === 'user' && m.content === run.userMsg.content && m.created_at >= run.since)) state.messages.push(run.userMsg);
      state.messages.push(msg);
    }
    renderThread();
  }
  refreshLists();
}

async function refreshLists() {
  const [f, d, c] = await Promise.all([api('/api/files'), api('/api/decisions'), api('/api/chats')]);
  state.files = f.files; state.decisions = d.decisions; state.chats = c.chats;
  renderFiles(); renderDecisions(); renderChats(); renderTrack(); updateChatSub();
}

// ---------- conversations ----------
function setActiveChat(id) {
  state.chatId = id || null;
  if (id) localStorage.setItem(`fde.chat.${WS}`, id); else localStorage.removeItem(`fde.chat.${WS}`);
  renderChats();
}
async function reloadMessages() {
  const chatId = state.chatId, tok = state.chatTok;
  const r = chatId ? await api(`/api/messages?chat=${encodeURIComponent(chatId)}`) : { messages: [] };
  if (tok !== state.chatTok || chatId !== state.chatId) return false; // the user moved to another chat meanwhile
  state.messages = r.messages;
  return true;
}
// Switch the workspace and the inspector to one chat. A decision id may be given to open it directly.
async function loadChat(chatId, { decisionId = null } = {}) {
  const tok = ++state.chatTok;
  setActiveChat(chatId);
  clearInspector();
  state.messages = [];
  renderThread();
  try {
    if (!(await reloadMessages())) return;
  } catch (e) {
    if (tok !== state.chatTok) return;
    state.messages = [{ role: 'assistant', content: `Could not load this chat: ${e.message}`, meta: { kind: 'error' } }];
  }
  renderThread();
  const latest = state.decisions.find((d) => d.chat_id === chatId);
  const pick = decisionId || (latest && latest.id);
  if (pick && !(state.running && state.running.chatId === chatId && !decisionId)) selectDecision(pick);
}
function newChat() {
  if (!state.chatId && !state.messages.length && !(state.running && state.running.chatId === null)) { $('#input').focus({ preventScroll: true }); return; }
  loadChat(null);
  $('#input').focus({ preventScroll: true });
}
function openDecision(id) {
  const d = state.decisions.find((x) => x.id === id);
  if (d && d.chat_id && d.chat_id !== state.chatId) return loadChat(d.chat_id, { decisionId: id });
  return selectDecision(id);
}
function renderChats() {
  const ul = $('#chat-list');
  if (!ul) return;
  const list = state.chats.slice();
  $('#chat-count').textContent = list.length || '';
  const items = [];
  if (!state.chatId) items.push(`<li class="on new"><div class="cl-t">New chat</div><div class="cl-s">${state.running && state.running.chatId === null ? 'Starting…' : 'Not started'}</div></li>`);
  for (const c of list) {
    const run = state.running && state.running.chatId === c.id;
    const dots = c.decisions.slice(0, 6).map((d) => `<span class="vdot ${vClass(d.verdict)}" title="D${d.seq} · ${h(d.verdict)}"></span>`).join('');
    items.push(`<li data-chat="${h(c.id)}" class="${c.id === state.chatId ? 'on' : ''}"><div class="cl-t">${h(c.title || 'Untitled chat')}</div><div class="cl-s">${run ? '<span class="t-ok">Analysing…</span>' : `${c.decisions.length ? `${dots}<span>${c.decisions.map((d) => `D${d.seq}`).slice(0, 3).join(', ')}${c.decisions.length > 3 ? '…' : ''}</span>` : '<span>No decisions</span>'}`}<span class="cl-time">${ago(c.updated_at)}</span></div></li>`);
  }
  ul.innerHTML = items.join('') || '<li class="empty-small">Your conversations appear here.</li>';
  $$('li[data-chat]', ul).forEach((li) => li.onclick = () => { if (li.dataset.chat !== state.chatId) loadChat(li.dataset.chat); setView('chat'); closeSide(); });
}

// ---------- inspector ----------
// Reset everything decision-specific. Any request still in flight for the old decision is ignored (selTok).
function clearInspector() {
  state.selTok++;
  state.current = null;
  state.graphDirty = true; state.g3Dirty = true;
  if ($('#graph-wrap').classList.contains('full')) $('#g-expand').click();
  if (state.g3 && state.g3.clear) state.g3.clear();
  if (state.cy) { state.cy.destroy(); state.cy = null; }
  ['#tab-report', '#trace-read', '#node-detail', '#graph-legend'].forEach((sel) => { const el = $(sel); if (el) el.innerHTML = ''; });
  if ($('#trace-pre')) $('#trace-pre').textContent = '';
  $('#insp').hidden = true; $('#insp-empty').hidden = false;
  updateInspectorEmpty();
  renderDecisions();
}
function updateInspectorEmpty() {
  const running = state.running && state.running.chatId === state.chatId;
  $('#insp-empty-title').textContent = running ? 'Analysis in progress' : state.chatId ? 'No decision in this chat yet' : 'New chat';
  $('#insp-empty-text').textContent = running ? 'The audit report for this analysis appears here when the audit finishes.' : 'The audit report for an analysis in this chat appears here.';
}
async function selectDecision(id) {
  const tok = ++state.selTok, chatAt = state.chatId;
  let r;
  try { r = await api(`/api/decisions/${id}`); } catch (e) { if (tok === state.selTok) toast(`Could not open the decision: ${e.message}`, 'bad'); return; }
  // ignore late responses and decisions that do not belong to the chat on screen
  if (tok !== state.selTok || chatAt !== state.chatId) return;
  if (r.decision.chat_id && r.decision.chat_id !== state.chatId) return;
  state.current = r;
  renderDecisions();
  $('#insp-empty').hidden = true; $('#insp').hidden = false;
  const d = state.current.decision;
  $('#insp-id').textContent = `Decision D${d.seq}`;
  $('#insp-verdict').outerHTML = `<span id="insp-verdict">${verdictChip(d.verdict)}</span>`;
  $('#insp-q').textContent = d.question;
  $('#insp-q').title = d.question;
  renderReport();
  renderTrace();
  state.graphDirty = true; state.g3Dirty = true;
  if (!$('#tab-graph').hidden) renderGraph();
}

function showTab(tab) {
  $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  ['report', 'graph', 'trace'].forEach((t) => ($(`#tab-${t}`).hidden = t !== tab));
  if (tab === 'graph') requestAnimationFrame(() => renderGraph());
}

function srcText(f) {
  const p = f.provenance;
  if (!p) return `<span class="muted">${f.source_type === 'model_knowledge' ? 'General knowledge' : 'No source'}</span>`;
  if (!p.file_id) return `<span class="muted">Chat message</span>${p.quote ? `<div class="muted" style="font-size:11.5px">“${h(p.quote)}”</div>` : ''}`;
  const loc = p.locator_corrected || (p.cells && p.cells.length === 1 ? p.cells[0] : p.locator) || '';
  const where = p.page ? `p.${p.page} · line ${p.line || '?'}` : loc;
  return `<a class="src-link" data-file="${h(p.file_id)}" data-cell="${h(p.cells && p.cells.length === 1 ? p.cells[0] : '')}" data-range="${h(p.locator || '')}" data-page="${p.page || ''}" data-line="${p.line || ''}">${h(p.file_name || p.file_id)}</a><div class="mono muted">${h(where)}${p.aggregate ? ` · ${h(p.aggregate)}${p.cell_count ? ` of ${p.cell_count} cells` : ''}${p.filter ? ` where ${h(p.filter.column)} ${h(p.filter.op || '==')} ${h(p.filter.value)}` : ''}` : ''}</div>`;
}

function trendCharts(facts) {
  const groups = {};
  for (const f of facts) {
    if (!f.metric || !f.period || typeof f.audit_value !== 'number') continue;
    const g = (groups[f.metric] = groups[f.metric] || {});
    if (!(f.period in g) || f.status === 'verified') g[f.period] = { v: f.audit_value, unit: f.unit, st: f.status };
  }
  const charts = Object.entries(groups).filter(([, g]) => Object.keys(g).length >= 2).slice(0, 6);
  if (!charts.length) return '';
  return `<div class="charts">${charts.map(([metric, g]) => {
    const per = Object.keys(g).sort();
    const vals = per.map((p) => g[p].v);
    const max = Math.max(...vals.map(Math.abs)) || 1;
    const W = 200, H = 92, bw = Math.min(34, (W - 10) / per.length - 10);
    const step = (W - 10) / per.length;
    const bars = per.map((p, i) => {
      const v = g[p].v, bh = Math.max(2, (Math.abs(v) / max) * 56);
      const x = 5 + i * step + (step - bw) / 2, y = 70 - bh;
      const col = g[p].st === 'mismatch' ? '#d9776b' : ['verified', 'verified_ocr'].includes(g[p].st) ? '#5fa883' : '#4a4844';
      return `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="3" fill="${col}"/><text x="${x + bw / 2}" y="${y - 4}" font-size="9" text-anchor="middle" fill="#ece6da">${h(fmtNum(v, g[p].unit))}</text><text x="${x + bw / 2}" y="84" font-size="9" text-anchor="middle" fill="#8f8a80">${h(p.length > 9 ? p.slice(0, 9) : p)}</text>`;
    }).join('');
    const growth = vals.length >= 2 && vals[0] ? ((vals[vals.length - 1] / vals[0] - 1) * 100) : null;
    return `<div class="chart"><h5>${h(metric.replace(/_/g, ' '))}${growth !== null ? ` <span class="muted" style="font-weight:500;text-transform:none">${growth >= 0 ? '+' : ''}${growth.toFixed(1)}% over period</span>` : ''}</h5><svg viewBox="0 0 ${W} ${H}">${bars}</svg></div>`;
  }).join('')}</div><div class="note">Values as found in the sources by the audit. Lighter bars are not fully verified.</div>`;
}

function renderReport() {
  const { decision: d, outcomes, events } = state.current;
  const a = d.audit, c = d.confidence, ev = c.evidence, hi = c.historical, cal = c.calibration;
  const facts = a.facts, calcs = a.calculations;
  const superseded = events.filter((e) => e.type === 'superseded_by');
  const cntCls = (n, bad) => (n ? (bad ? 'bad' : 'warn') : 'ok');
  const sec = (id, title, count, body, { open = false, cls = '' } = {}) => `<details class="r-sec" id="sec-${id}" ${open ? 'open' : ''}><summary>${title}${count !== null && count !== undefined ? ` <span class="cnt ${cls}">${count}</span>` : ''}</summary><div class="r-body">${body}</div></details>`;
  const html = [];
  if (superseded.length) html.push(`<div class="item warn" style="margin-bottom:10px">A later analysis revised this decision: ${superseded.map((e) => `<a class="src-link" data-dec="${h(e.payload.decision_id)}">D${e.payload.seq}</a>`).join(', ')}. This record is kept unchanged.</div>`);
  if (d.supersedes) html.push(`<div class="item" style="margin-bottom:10px">This decision revises an <a class="src-link" data-dec="${h(d.supersedes)}">earlier decision</a>, which is preserved unchanged.</div>`);

  // summary
  const vk = vClass(a.verdict);
  const factsOk = a.stats.verified_facts + a.stats.user_facts;
  const checksFailed = a.stats.calc_errors + a.contradictions.filter((x) => x.severity !== 'info').length;
  const contraN = a.contradictions.filter((x) => x.severity !== 'info').length;
  const missHigh = a.missing.filter((m) => m.materiality === 'high').length;
  const row = (cls, label, value, desc, jump) => `<button class="srow" data-jump="${jump}"><span class="sdot ${cls}"></span><span class="sl">${label}</span><span class="sv">${value}</span>${desc ? `<span class="sd">${desc}</span>` : ''}</button>`;
  html.push(`<div class="summary">
    <div class="verdict ${vk}"><div class="v-top"><span class="vdot ${vk}"></span><span class="lbl">Audit verdict</span></div><div class="v">${h(a.verdict)}</div>${a.verdict_reasons.length ? `<p class="v-why">${h(a.verdict_reasons[0])}${a.verdict_reasons.length > 1 ? ` <span class="muted">+${a.verdict_reasons.length - 1} more</span>` : ''}</p>` : ''}</div>
    <div class="srows">
      ${row(ev.estimable ? ({ Strong: 'ok', Moderate: 'warn' }[ev.level.split(' ')[0]] || 'bad') : 'gap', 'Evidence support', ev.estimable ? `${h(ev.level)} · <span class="mono">${ev.score}/100</span>` : 'Not estimable', cal.applied && cal.calibrated_level !== ev.level ? `history-adjusted to ${h(cal.calibrated_level)}` : '', 'confidence')}
      ${row(a.facts.some((f) => f.status === 'mismatch') ? 'bad' : factsOk === a.stats.chain_facts && a.stats.chain_facts ? 'ok' : a.stats.chain_facts ? 'warn' : 'gap', 'Facts traced', `<span class="mono">${factsOk}/${a.stats.chain_facts}</span>`, a.stats.user_facts ? `${a.stats.user_facts} user-stated` : '', 'evidence')}
      ${row(a.stats.calc_errors ? 'bad' : a.stats.calcs ? (a.stats.calcs_verified === a.stats.calcs ? 'ok' : 'warn') : 'gap', 'Calculations reproduced', a.stats.calcs ? `<span class="mono">${a.stats.calcs_verified}/${a.stats.calcs}</span>` : 'none', a.stats.calc_errors ? `${a.stats.calc_errors} incorrect` : '', 'calcs')}
      ${row(contraN ? 'bad' : 'ok', 'Contradictions', `<span class="mono">${contraN}</span>`, '', 'contradictions')}
      ${row(missHigh ? 'warn' : a.missing.length ? 'gap' : 'ok', 'Missing information', `<span class="mono">${a.missing.length}</span>`, missHigh ? `${missHigh} high materiality` : '', 'missing')}
      ${row(hi.n ? (hi.hits / hi.n >= 0.5 ? 'ok' : 'bad') : 'gap', 'Track record', hi.n ? `<span class="mono">${hi.hits}/${hi.n}</span> in range` : '—', hi.n ? (hi.sufficient ? `est. ${pct(hi.hit_rate_posterior_mean)}` : 'too few for an estimate') : hi.category ? 'no outcomes yet' : 'no forecast', 'confidence')}
    </div>`);
  // key findings
  const F = [];
  a.errors.filter((e) => e.established).forEach((e) => F.push(['bad', 'x', `<b>${h(e.type.replace(/_/g, ' '))}</b> — ${h(e.description)}`, 'errors']));
  a.contradictions.filter((x) => x.severity !== 'info' && x.type !== 'constraint_violation' && !a.errors.some((e) => e.established && x.refs.includes(e.ref))).forEach((x) => F.push(['bad', 'alert', `<b>${h(x.type.replace(/_/g, ' '))}</b> — ${h(x.description)}`, 'contradictions']));
  a.claims.filter((x) => x.status === 'refuted_assertion').forEach((x) => F.push(['ok', 'check', `<b>User claim tested</b> — ${h(x.reasons.join(' '))}`, 'claims']));
  a.constraints.forEach((k) => F.push([k.status === 'satisfied' ? 'ok' : k.status === 'violated' ? 'bad' : 'gap', k.status === 'satisfied' ? 'check' : k.status === 'violated' ? 'x' : 'q', `<b>Constraint ${h(k.status.replace(/_/g, ' '))}</b> — ${h(k.description)}`, 'constraints']));
  a.missing.filter((m) => m.materiality === 'high').forEach((m) => F.push(['gap', 'q', `<b>Missing</b> — ${h(m.text)}`, 'missing']));
  a.errors.filter((e) => !e.established).slice(0, 3).forEach((e) => F.push(['warn', 'alert', `<b>Suspected</b> — ${h(e.description)}`, 'errors']));
  if (F.length) html.push(`<div class="findings"><div class="f-h">Key findings</div>${F.slice(0, 6).map(([cls, icn, txt, target]) => `<button class="finding" data-jump="${target}"><span class="fi ${cls}">${ic(icn, 12, 2.8)}</span><span class="ft">${txt}</span></button>`).join('')}${F.length > 6 ? `<div class="f-more">${F.length - 6} more in the sections below</div>` : ''}</div>`);
  html.push('</div>');

  html.push(sec('conclusion', 'QRS conclusion', null, `<div class="muted" style="font-size:12px;margin-bottom:6px">${new Date(d.created_at).toLocaleString()} · ${h(d.category.replace(/_/g, ' '))} · model ${h(d.model)}</div><div style="font-size:12.5px;margin-bottom:8px"><span class="muted">Question:</span> ${h(d.question)}</div><blockquote class="concl">${h(a.conclusion.statement || '(no conclusion stated)')}</blockquote>${a.verdict_reasons.length > 1 ? `<div class="rel-h">Why this verdict</div><ul class="why">${a.verdict_reasons.map((r) => `<li>${h(r)}</li>`).join('')}</ul>` : ''}`, { open: false }));

  const evBody = ev.estimable
    ? `<div class="big">${h(ev.level)} <span class="muted" style="font-size:13px;font-weight:500">${ev.score}/100</span></div><div class="bar lv-${ev.level.split(' ')[0]}"><i style="width:${ev.score}%"></i></div>
      ${ev.factors.map((f) => `<div class="factor"><span>${h(f.name)}<div class="d">${h(f.detail)}</div></span><b>${f.effect === null ? 'n/a' : f.effect + '%'}</b></div>`).join('')}
      <div class="factor" style="border-top:1px solid var(--line);margin-top:4px;padding-top:6px"><span>Weighted base</span><b>${ev.base}</b></div>
      ${ev.penalties.map((p) => `<div class="factor"><span>${h(p.name)}</span><b class="pen">${p.points}</b></div>`).join('')}
      <div class="note">${h(ev.note)}</div>`
    : `<div class="big">Not estimable</div><p style="margin:0">${h(ev.reason)}</p>`;
  const iv = hi.hit_rate_interval_90 || [0, 1];
  const hiBody = `<div class="big">${hi.n ? `${hi.hits}/${hi.n} inside range` : 'No history'}</div>
      ${hi.n ? `<div class="bar range"><i style="left:${iv[0] * 100}%;width:${(iv[1] - iv[0]) * 100}%"></i><b style="left:calc(${hi.hit_rate_posterior_mean * 100}% - 1px)"></b></div>` : ''}
      <p style="margin:4px 0 6px;font-size:12.5px">${h(hi.description)}</p>
      ${hi.n ? `<div class="factor"><span>Estimated hit rate (90% interval)</span><b>${pct(hi.hit_rate_posterior_mean)} (${pct(iv[0])}–${pct(iv[1])})</b></div><div class="factor"><span>Mean absolute error</span><b>${pct(hi.mape, 1)}</b></div><div class="factor"><span>Document-verified / user-reported</span><b>${hi.document_verified} / ${hi.user_reported}</b></div>` : ''}
      <div class="note"><b>Calibration:</b> ${h(cal.explanation)}</div>`;
  html.push(sec('confidence', 'Confidence assessment', null, `<div class="conf-grid"><div class="conf"><h4>Evidence support · this decision</h4>${evBody}</div><div class="conf"><h4>Historical reliability${hi.category ? ` · ${h(hi.category.replace(/_/g, ' '))}` : ''}</h4>${hiBody}</div></div>`, { open: false }));

  const charts = trendCharts(facts);
  if (charts) html.push(sec('charts', 'Figures in the evidence', null, charts, { open: false }));

  const badFacts = facts.filter((f) => ['mismatch', 'not_found', 'unsourced', 'invalid_locator', 'unreadable_source'].includes(f.status)).length;
  html.push(sec('evidence', 'Evidence and sources', facts.length, facts.length ? `<div class="tbl"><table class="fig"><thead><tr><th>ID</th><th>Fact</th><th class="num">Value</th><th>Source</th><th>Verification</th></tr></thead><tbody>${facts.map((f) => `<tr><td class="mono">${h(f.id)}</td><td>${h(f.label)}${f.notes && f.notes.length ? `<div class="muted" style="font-size:11.5px">${h(f.notes.join(' '))}</div>` : ''}</td><td class="num">${fmtNum(f.claimed_value, f.unit)}${f.status === 'mismatch' && f.source_value !== undefined ? `<div class="t-bad" style="font-size:11.5px">source: ${fmtNum(f.source_value, f.unit)}</div>` : ''}</td><td style="min-width:130px">${srcText(f)}</td><td>${stChip(f.status)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted" style="margin:0">No evidence was extracted.</p>', { open: false, cls: cntCls(badFacts, facts.some((f) => f.status === 'mismatch')) }));

  html.push(sec('calcs', 'Calculation verification', calcs.length, calcs.length ? `<div class="tbl"><table class="fig"><thead><tr><th>ID</th><th>Calculation</th><th class="num">Stated</th><th class="num">Recomputed</th><th>Result</th></tr></thead><tbody>${calcs.map((x) => `<tr><td class="mono">${h(x.id)}</td><td>${h(x.description)}<div class="mono muted">${h(x.expression)}</div>${x.error ? `<div class="t-bad" style="font-size:11.5px">${h(x.error.cause)}</div>` : ''}</td><td class="num">${fmtNum(x.claimed, x.unit)}</td><td class="num">${fmtNum(x.recomputed, x.unit)}</td><td>${stChip(x.status)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted" style="margin:0">No calculations recorded.</p>', { open: false, cls: cntCls(a.stats.calc_errors, true) }));

  html.push(sec('claims', 'Claims', a.claims.length, a.claims.map((x) => `<div class="item ${(ST[x.status] || [])[1] || ''}"><div class="row"><span><span class="mono">${h(x.id)}</span> ${h(x.text)}</span>${stChip(x.status)}</div><div class="meta">${h(x.kind)} · supported by ${x.supported_by.length ? x.supported_by.map(h).join(', ') : 'nothing cited'}${x.contradicted_by.length ? ` · contradicted by ${x.contradicted_by.map(h).join(', ')}` : ''}</div><div class="meta">${h(x.reasons.join(' '))}</div></div>`).join('') || '<p class="muted" style="margin:0">None.</p>', { cls: cntCls(a.claims.filter((x) => ['contradicted', 'undermined', 'unverified'].includes(x.status)).length, a.claims.some((x) => x.status === 'contradicted')) }));
  const realContra = a.contradictions.filter((x) => x.severity !== 'info').length;
  html.push(sec('contradictions', 'Contradictions', a.contradictions.length, a.contradictions.map((x) => `<div class="item ${x.severity === 'info' ? 'ok' : 'bad'}"><span class="mono">${h(x.id)}</span> ${h(x.description)}<div class="meta">${h(x.type.replace(/_/g, ' '))} · ${h(x.severity)}</div></div>`).join('') || '<p class="muted" style="margin:0">None detected.</p>', { cls: cntCls(realContra, true) }));
  html.push(sec('errors', 'Errors identified', a.errors.length, a.errors.map((e) => `<div class="item ${e.established ? 'bad' : 'warn'}"><b>${h(e.ref)}</b> · ${h(e.type.replace(/_/g, ' '))} · ${e.established ? 'established by evidence' : 'suspected, not proven'}<div>${h(e.description)}</div><div class="meta">Likely cause: ${h(e.likely_cause)}</div></div>`).join('') || '<p class="muted" style="margin:0">No errors established.</p>', { cls: cntCls(a.errors.length, a.errors.some((e) => e.established)) }));
  html.push(sec('missing', 'Missing information', a.missing.length, a.missing.map((m) => `<div class="item gap">${h(m.text)}<div class="meta">${h(m.materiality)} materiality · flagged by ${h(m.origin)}</div></div>`).join('') || '<p class="muted" style="margin:0">None flagged.</p>', { cls: cntCls(a.missing.filter((m) => m.materiality === 'high').length, false) }));
  html.push(sec('assumptions', 'Assumptions', a.assumptions.length, a.assumptions.map((x) => `<div class="item assume"><span class="mono">${h(x.id)}</span> ${h(x.text)}<div class="meta">${h(x.impact || 'unrated')} impact${x.basis ? ` · basis: ${h(x.basis)}` : ''}${x.used_by && x.used_by.length ? ` · used by ${x.used_by.map(h).join(', ')}` : ''}</div></div>`).join('') || '<p class="muted" style="margin:0">None stated.</p>'));
  if (a.constraints.length) html.push(sec('constraints', 'Constraints', a.constraints.length, a.constraints.map((k) => `<div class="item ${(ST[k.status] || [])[1] || ''}"><div class="row"><span><span class="mono">${h(k.id)}</span> ${h(k.description)}</span>${stChip(k.status)}</div><div class="meta">${k.evaluation && k.evaluation.left !== undefined ? `value ${fmtNum(k.evaluation.left)} ${h(k.evaluation.op || '')} ${k.evaluation.right !== undefined ? fmtNum(k.evaluation.right) : ''}` : h(k.evaluation && k.evaluation.error || '')} · ${h(k.origin || 'rule')}${k.origin === 'user' ? (k.origin_verified ? ' · wording found in chat' : ' · wording not found in chat') : ''}</div></div>`).join(''), { cls: cntCls(a.constraints.filter((k) => k.status !== 'satisfied').length, a.constraints.some((k) => k.status === 'violated')) }));
  const failedChecks = (a.integrity || []).filter((x) => !x.ok);
  if ((a.integrity || []).length) html.push(sec('integrity', 'Source integrity checks', `${failedChecks.length ? `${failedChecks.length} failed` : 'all passed'} of ${a.integrity.length}`, (failedChecks.map((x) => `<div class="item ${x.severity === 'info' ? 'warn' : 'bad'}">${h(x.message)}<div class="meta">${h(x.file_name)} · ${h(x.check.replace(/_/g, ' '))}</div></div>`).join('') || '') + `<div class="note">${a.integrity.filter((x) => x.ok).length} checks passed: totals, accounting identities, statement balances and record consistency computed directly from the files.</div>`, { cls: failedChecks.length ? 'bad' : 'ok' }));

  const U = a.uncertainty;
  html.push(sec('uncertainty', 'Uncertainty', null, `<div class="buckets"><div class="bucket ok"><b>${U.supported.length}</b>Supported<div class="ids">${U.supported.join(' ')}</div></div><div class="bucket warn"><b>${U.uncertain.length}</b>Uncertain<div class="ids">${U.uncertain.join(' ')}</div></div><div class="bucket gap"><b>${U.unverifiable.length}</b>Could not verify<div class="ids">${U.unverifiable.join(' ')}</div></div><div class="bucket bad"><b>${U.proven_false.length}</b>Proven false<div class="ids">${U.proven_false.join(' ')}</div></div></div><div class="note">“Could not verify” means the audit could not confirm an item — it is not evidence that the item is false. “Proven false” items conflict with source data or independent recomputation.</div>`, { open: false }));

  if (a.predictions.length) {
    html.push(sec('predictions', 'Predictions and outcomes', a.predictions.length, a.predictions.map((p) => {
      const cr = (cal.calibrated_ranges || []).find((x) => x.id === p.id);
      const outs = outcomes.filter((o) => o.prediction_id === p.id);
      return `<div class="item"><div class="row"><span><span class="mono">${h(p.id)}</span> ${h(p.target)}: <b>${fmtNum(p.predicted_value, p.unit)}</b>${p.low !== undefined && p.low !== null ? ` <span class="muted">(${fmtNum(p.low, p.unit)} – ${fmtNum(p.high, p.unit)})</span>` : ''}</span>${stChip(p.status)}</div>
        ${cr ? `<div class="meta">History-calibrated range: <b>${fmtNum(cr.calibrated_low, p.unit)} – ${fmtNum(cr.calibrated_high, p.unit)}</b> · ${h(cr.basis)}</div>` : ''}
        ${outs.map((o) => `<div style="margin-top:8px">${rangeViz(o.comparison, p.unit)}<div class="meta">${stChip(o.verification)} recorded ${new Date(o.created_at).toLocaleString()} · error ${(o.comparison.pct_error * 100).toFixed(1)}%</div></div>`).join('') || '<div class="meta">No outcome yet. Tell the chat the actual figure when it is known.</div>'}</div>`;
    }).join(''), { open: false }));
  }
  html.push(sec('history', 'Record history', events.length, events.map((e) => `<div class="meta" style="padding:2px 0">${new Date(e.created_at).toLocaleString()} · ${h(e.type.replace(/_/g, ' '))}${e.payload && e.payload.outcome_id ? ` (${h(e.payload.prediction_id)}, ${h(e.payload.verification.replace(/_/g, ' '))})` : ''}</div>`).join('') + '<div class="note">The original decision and audit are never edited. Outcomes and revisions are appended as new records.</div>'));
  const el = $('#tab-report');
  el.innerHTML = html.join('');
  bindSourceLinks(el);
  $$('[data-jump]', el).forEach((b) => b.onclick = () => { const s = $(`#sec-${b.dataset.jump}`); if (s) { s.open = true; s.scrollIntoView({ behavior: 'smooth', block: 'start' }); } });
  el.scrollTop = 0;
}

function bindSourceLinks(root) {
  $$('.src-link[data-file]', root).forEach((a) => a.onclick = () => openFile(a.dataset.file, { cell: a.dataset.cell, range: a.dataset.range, page: Number(a.dataset.page) || null, line: Number(a.dataset.line) || null }));
  $$('.src-link[data-dec]', root).forEach((a) => a.onclick = () => selectDecision(a.dataset.dec));
}

function jsonHighlight(obj) {
  return h(JSON.stringify(obj, null, 2)).replace(/(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/g, (m, str, colon, kw) => {
    if (str) return colon ? `<span class="j-k">${str}</span>${colon}` : `<span class="j-s">${str}</span>`;
    if (kw) return `<span class="j-b">${m}</span>`;
    return `<span class="j-n">${m}</span>`;
  });
}
function traceReadable(t) {
  const v = (x) => (x === undefined || x === null ? '—' : typeof x === 'number' ? h(+x.toFixed(6)) : h(x));
  const row = (k, val) => `<div class="tk"><span>${h(k)}</span><span class="mono">${val}</span></div>`;
  const ref = (p) => (p ? `${p.file_id ? `<a class="src-link" data-file="${h(p.file_id)}" data-cell="${h(p.cells && p.cells.length === 1 ? p.cells[0] : '')}" data-range="${h(p.locator || '')}">${h(p.file_name || p.file_id)}</a> ` : '<span class="muted">chat</span> '}<span class="mono">${h(p.locator || '')}</span>${p.aggregate ? ` <span class="muted">${h(p.aggregate)}</span>` : ''}` : '<span class="muted">—</span>');
  const block = (title, n, body) => `<section class="tsec"><h5>${h(title)}${n !== null ? ` <span class="muted">${n}</span>` : ''}</h5>${body}</section>`;
  const a = t.audit || {};
  return [
    block('Record', null, `<div class="tgrid">${row('schema', h(t.schema))}${row('decision', `${h(t.decision_id)} · D${h(t.sequence)}`)}${row('created', h(t.created_at))}${row('model', h(t.model))}${row('category', h(t.category))}${t.supersedes ? row('supersedes', h(t.supersedes)) : ''}${row('verdict', h(a.verdict))}</div>`),
    block('Inputs', (t.inputs.files || []).length + ' files', `<div class="tbl"><table class="fig tt"><thead><tr><th>File</th><th>SHA-256</th><th>Status</th><th>Used</th></tr></thead><tbody>${(t.inputs.files || []).map((f) => `<tr><td>${h(f.name)}</td><td class="mono">${h((f.sha256 || '').slice(0, 12))}…</td><td>${h(f.status)}</td><td>${f.used ? 'yes' : '—'}</td></tr>`).join('')}</tbody></table></div>`),
    block('Evidence references', t.evidence.length, `<div class="tbl"><table class="fig tt"><thead><tr><th>ID</th><th>Fact</th><th class="num">Claimed</th><th class="num">In source</th><th>Reference</th><th>Result</th></tr></thead><tbody>${t.evidence.map((e) => `<tr><td class="mono">${h(e.id)}</td><td>${h(e.label)}</td><td class="num mono">${v(e.value_claimed)}</td><td class="num mono">${v(e.value_in_source)}</td><td>${ref(e.provenance)}</td><td>${stChip(e.verification)}</td></tr>`).join('')}</tbody></table></div>`),
    block('Calculations', t.calculations.length, t.calculations.map((c) => `<div class="tcalc"><div class="row"><span><span class="mono">${h(c.id)}</span> ${h(c.description)}</span>${stChip(c.verification)}</div><code>${h(c.expression)} = ${v(c.recomputed_result)}</code><div class="meta">claimed ${v(c.claimed_result)}${c.inputs && c.inputs.length ? ` · inputs ${c.inputs.map((i) => `${h(i.id)}=${v(i.value_used)}`).join(', ')}` : ''}${c.error ? ` · <span class="t-bad">${h(c.error.cause || '')}</span>` : ''}</div></div>`).join('') || '<p class="muted">None.</p>'),
    block('Audit findings', null, `${(a.reasons || []).map((r) => `<div class="tf">${h(r)}</div>`).join('')}${(t.contradictions || []).map((x) => `<div class="tf bad"><span class="mono">${h(x.id)}</span> ${h(x.description)}</div>`).join('')}${(a.errors || []).map((x) => `<div class="tf ${x.established ? 'bad' : 'warn'}"><span class="mono">${h(x.ref)}</span> ${h(x.description)}</div>`).join('')}${(t.missing_information || []).map((x) => `<div class="tf gap"><span class="mono">${h(x.id)}</span> ${h(x.text)}</div>`).join('')}`),
    block('Predictions', t.predictions.length, t.predictions.map((p) => `<div class="tf"><span class="mono">${h(p.id)}</span> ${h(p.target)} → <span class="mono">${v(p.predicted_value)}</span>${p.low !== undefined && p.low !== null ? ` <span class="muted mono">[${v(p.low)}, ${v(p.high)}]</span>` : ''}</div>`).join('') || '<p class="muted">None.</p>'),
    block('Outcomes', t.post_decision_records.outcomes.length, t.post_decision_records.outcomes.map((o) => `<div class="tf ${o.comparison && o.comparison.hit ? 'ok' : 'bad'}"><span class="mono">${h(o.prediction_id)}</span> actual <span class="mono">${v(o.actual)}</span> · ${h(o.verification)}${o.comparison ? ` · error ${(o.comparison.pct_error * 100).toFixed(1)}%` : ''}</div>`).join('') || '<p class="muted">No outcomes reported yet.</p>'),
  ].join('');
}

async function renderTrace() {
  const id = state.current.decision.id;
  try {
    const t = await api(`/api/decisions/${id}/trace.json`);
    if (state.current.decision.id !== id) return;
    state.traceObj = t;
    $('#trace-meta').textContent = `${t.schema} · ${t.evidence.length} evidence items · ${t.calculations.length} calculations · ${t.post_decision_records.outcomes.length} outcomes`;
    $('#trace-pre').innerHTML = jsonHighlight(t);
    $('#trace-read').innerHTML = traceReadable(t);
    bindSourceLinks($('#trace-read'));
  } catch (e) { $('#trace-pre').textContent = `Trace unavailable: ${e.message}`; }
}

async function download(kind) {
  if (!state.current) return;
  const d = state.current.decision;
  const path = kind === 'trace' ? `/api/decisions/${d.id}/trace.json` : `/api/decisions/${d.id}/report.md`;
  try {
    const res = await fetch(path, { headers: { 'x-workspace': WS } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = kind === 'trace' ? `decision-D${d.seq}-trace.json` : `decision-D${d.seq}-audit-report.md`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(kind === 'trace' ? 'Decision trace downloaded' : 'Audit report downloaded');
  } catch (e) { toast(`Download failed: ${e.message}`, 'bad'); }
}

// ---------- evidence graph ----------
const NODE_COLORS = { source: '#b9b2a4', location: '#6f6b64', fact: '#ece6da', calculation: '#7fb89b', claim: '#a39d92', assumption: '#a99bb8', constraint: '#c9a35c', missing: '#5a5751', contradiction: '#d9776b', prediction: '#c2b28a', outcome: '#5fa883', conclusion: '#f5efe3' };
const STATUS_RING = { ok: '#5fa883', warn: '#d1a24a', bad: '#d9776b', gap: '#6f6b64', user: '#b9a67e', assume: '#a99bb8' };
const LAYER = { source: 0, location: 1, fact: 2, assumption: 2, calculation: 3, constraint: 4, claim: 4, contradiction: 3.5, missing: 4.6, prediction: 5, conclusion: 6, outcome: 6 };
const TYPE_LABEL = { source: 'Source file', location: 'Source location', fact: 'Extracted fact', calculation: 'Calculation', claim: 'Claim', assumption: 'Assumption', constraint: 'Constraint', missing: 'Missing information', contradiction: 'Contradiction', prediction: 'Prediction', outcome: 'Actual outcome', conclusion: 'Conclusion' };
const BAD_ST = new Set(['mismatch', 'error', 'contradicted', 'violated']);

function nodeCls(n) {
  return n.type === 'conclusion' ? ({ Supported: 'ok', 'Partially Supported': 'warn', Contradicted: 'bad', 'Insufficient Evidence': 'gap' }[n.status]) : (ST[n.status] || [])[1] || (n.type === 'missing' ? 'gap' : n.type === 'contradiction' ? 'bad' : n.type === 'outcome' ? (n.status === 'hit' ? 'ok' : 'bad') : '');
}
function edgeColor(e) { return e.status === 'bad' || BAD_ST.has(e.status) ? '#d9776b' : e.status === 'assumption' ? '#a99bb8' : e.status === 'missing' ? '#4a4844' : '#8a857b'; }
const hex = (c) => parseInt(String(c).replace('#', ''), 16);
state.graphMode = '3d';

function renderLegend(g) {
  $('#graph-legend').innerHTML = [['source', 'Source'], ['fact', 'Fact'], ['calculation', 'Calculation'], ['claim', 'Claim'], ['assumption', 'Assumption'], ['contradiction', 'Contradiction'], ['missing', 'Missing'], ['prediction', 'Prediction'], ['outcome', 'Outcome']]
    .filter(([t]) => g.nodes.some((n) => n.type === t)).map(([t, l]) => `<span><i style="background:${NODE_COLORS[t]}"></i>${l}</span>`).join('') + '<span><i style="background:transparent;border:2px solid #5fa883"></i>verified</span><span><i style="background:transparent;border:2px solid #d1a24a"></i>uncertain</span><span><i style="background:transparent;border:2px solid #d9776b"></i>contradicted</span>';
}

function renderGraph() {
  if (!state.current) return;
  const use3d = state.graphMode === '3d' && state.g3;
  $('#g3d').hidden = !use3d; $('#cy').hidden = use3d;
  $('#graph-hint').textContent = use3d ? 'Drag to orbit · scroll to zoom · click a node' : 'Drag to pan · scroll to zoom · click a node';
  if (use3d) {
    if (state.g3Dirty === false) { state.g3.resize(); return; }
    state.g3Dirty = false;
    const g = state.current.graph;
    state.g3.resize();
    state.g3.setGraph(g, { fill: (t) => hex(NODE_COLORS[t] || '#64748b'), ring: (n) => (STATUS_RING[nodeCls(n)] ? hex(STATUS_RING[nodeCls(n)]) : null), edge: (e) => hex(edgeColor(e)), layer: (t) => LAYER[t] ?? 4 });
    renderLegend(g);
    showNode('conclusion', true);
    return;
  }
  if (!window.cytoscape) return;
  if (!state.graphDirty && state.cy) { state.cy.resize(); return; }
  state.graphDirty = false;
  const g = state.current.graph;
  const groups = {};
  g.nodes.forEach((n) => { const L = LAYER[n.type] ?? 4; (groups[L] = groups[L] || []).push(n); });
  const layers = Object.keys(groups).map(Number).sort((a, b) => a - b);
  const pos = {};
  let y = 0;
  const PER = 5;
  layers.forEach((L) => {
    const arr = groups[L];
    const rows = Math.ceil(arr.length / PER);
    arr.forEach((n, i) => {
      const row = Math.floor(i / PER), col = i % PER;
      const inRow = Math.min(PER, arr.length - row * PER);
      pos[n.id] = { x: (col - (inRow - 1) / 2) * 170 + (row % 2 ? 40 : 0), y: y + row * 72 };
    });
    y += rows * 72 + 46;
  });
  const els = [
    ...g.nodes.map((n) => {
      const cls = nodeCls(n);
      return { data: { id: n.id, label: n.label.length > 44 ? n.label.slice(0, 42) + '…' : n.label, type: n.type, fill: NODE_COLORS[n.type] || '#334155', ring: STATUS_RING[cls] || '#3a3b40' }, position: pos[n.id] };
    }),
    ...g.edges.map((e) => ({ data: { id: e.id, source: e.source, target: e.target, rel: e.rel, color: edgeColor(e), dash: e.status === 'missing' || e.status === 'assumption' ? 'dashed' : 'solid' } })),
  ];
  if (state.cy) state.cy.destroy();
  state.cy = cytoscape({
    container: $('#cy'), elements: els, layout: { name: 'preset', fit: true, padding: 30 }, wheelSensitivity: 0.25, minZoom: 0.15, maxZoom: 2.5,
    style: [
      { selector: 'node', style: { 'background-color': 'data(fill)', 'border-width': 3, 'border-color': 'data(ring)', label: 'data(label)', color: '#c9c2b4', 'font-size': 10, 'font-family': 'Inter, system-ui, sans-serif', 'text-wrap': 'wrap', 'text-max-width': 135, 'text-valign': 'bottom', 'text-margin-y': 5, width: 18, height: 18, 'text-background-color': '#161719', 'text-background-opacity': 0.8, 'text-background-padding': 1 } },
      { selector: 'node[type="conclusion"]', style: { width: 36, height: 36, shape: 'round-rectangle', 'font-weight': 700, 'font-size': 11 } },
      { selector: 'node[type="source"]', style: { shape: 'round-rectangle', width: 28, height: 22, 'font-weight': 600 } },
      { selector: 'node[type="location"]', style: { shape: 'round-rectangle', width: 14, height: 12 } },
      { selector: 'node[type="calculation"]', style: { shape: 'diamond', width: 22, height: 22 } },
      { selector: 'node[type="assumption"], node[type="prediction"]', style: { shape: 'hexagon', width: 20, height: 20 } },
      { selector: 'node[type="contradiction"]', style: { shape: 'triangle', width: 22, height: 20 } },
      { selector: 'node[type="missing"]', style: { 'background-opacity': 0.25, 'border-style': 'dashed' } },
      { selector: 'node[type="constraint"]', style: { shape: 'rectangle' } },
      { selector: 'node[type="outcome"]', style: { shape: 'star', width: 24, height: 24 } },
      { selector: 'edge', style: { width: 1.4, 'line-color': 'data(color)', 'target-arrow-color': 'data(color)', 'target-arrow-shape': 'triangle', 'arrow-scale': 0.7, 'curve-style': 'bezier', 'line-style': 'data(dash)' } },
      { selector: ':selected', style: { 'border-color': '#5fa883', 'border-width': 5, 'overlay-opacity': 0 } },
      { selector: '.faded', style: { opacity: 0.15 } },
      { selector: 'edge.hl', style: { width: 2.6, label: 'data(rel)', 'font-size': 9, color: '#ece6da', 'text-background-color': '#202125', 'text-background-opacity': 0.95, 'text-background-padding': 2, 'text-rotation': 'autorotate' } },
    ],
  });
  state.cy.on('tap', 'node', (e) => showNode(e.target.id()));
  state.cy.on('tap', (e) => { if (e.target === state.cy) state.cy.elements().removeClass('faded hl'); });
  const cy = state.cy;
  if (cy.zoom() < 0.6) {
    const bb = cy.elements().boundingBox();
    cy.zoom(0.6);
    cy.pan({ x: $('#cy').clientWidth / 2 - ((bb.x1 + bb.x2) / 2) * 0.6, y: 24 - bb.y1 * 0.6 });
  }
  renderLegend(g);
  showNode('conclusion', true);
}

function showNode(id, quiet) {
  const g = state.current.graph;
  const n = g.nodes.find((x) => x.id === id);
  if (!n) return;
  const cy = state.cy;
  if (state.g3 && !quiet && state.graphMode === '3d') state.g3.select(id);
  if (cy && !quiet) {
    cy.elements().removeClass('faded hl').unselect();
    const el = cy.getElementById(id);
    el.select();
    const nb = el.closedNeighborhood();
    cy.elements().not(nb).addClass('faded');
    nb.edges().addClass('hl');
  }
  const inc = g.edges.filter((e) => e.target === id), out = g.edges.filter((e) => e.source === id);
  const lbl = (nid) => (g.nodes.find((x) => x.id === nid) || { label: nid }).label;
  const relBtns = (list, key) => list.map((e) => `<button data-node="${h(e[key])}" title="${h(e.rel)} · ${h(lbl(e[key]))}">${h(e.rel)} · ${h(lbl(e[key]).slice(0, 36))}</button>`).join('');
  const d = n.data || {};
  let body = '';
  const kv = (k, v) => (v === undefined || v === null || v === '' ? '' : `<dt>${h(k)}</dt><dd>${v}</dd>`);
  switch (n.type) {
    case 'fact':
      body = `<dl class="kv">${kv('Status', stChip(d.status))}${kv('Value used', fmtNum(d.claimed_value, d.unit))}${d.source_value !== undefined ? kv('Value in source', fmtNum(d.source_value, d.unit)) : ''}${kv('Metric / period', h([d.metric, d.period].filter(Boolean).join(' · ')))}${kv('Source', srcText(d))}${d.scale && d.scale !== 1 ? kv('Scale applied', `×${d.scale.toLocaleString()}`) : ''}${d.ocr_confidence ? kv('Scan confidence', `${d.ocr_confidence}%`) : ''}</dl>${d.provenance && d.provenance.text ? `<div class="snippet">${h(d.provenance.text)}</div>` : ''}${d.notes && d.notes.length ? `<p class="muted" style="margin:6px 0 0">${h(d.notes.join(' '))}</p>` : ''}`; break;
    case 'calculation':
      body = `<dl class="kv">${kv('Status', stChip(d.status))}${kv('Expression', `<span class="mono">${h(d.expression)}</span>`)}${kv('Stated', fmtNum(d.claimed, d.unit))}${kv('Recomputed', fmtNum(d.recomputed, d.unit))}</dl><div class="tbl" style="margin-top:8px"><table class="fig"><thead><tr><th>Input</th><th class="num">Value used by audit</th><th>Status</th></tr></thead><tbody>${(d.inputs || []).map((i) => `<tr><td class="mono">${h(i.id)}</td><td class="num">${fmtNum(i.value_used)}</td><td>${stChip(i.status)}</td></tr>`).join('')}</tbody></table></div><p class="muted" style="margin:6px 0 0">${h(d.note || '')}${d.error ? ' ' + h(d.error.cause) : ''}</p>`; break;
    case 'claim':
      body = `<p style="margin:0 0 6px">${h(d.text)}</p><dl class="kv">${kv('Status', stChip(d.status))}${kv('Kind', h(d.kind))}${d.check ? kv('Rule check', `<span class="mono">${h(d.check.left)} ${h(d.check.op || '')} ${h(d.check.right || '')}</span>${d.check.result && d.check.result.left !== undefined ? ` → ${fmtNum(d.check.result.left)} vs ${fmtNum(d.check.result.right)}: <b>${d.check.result.ok ? 'true' : 'false'}</b>` : ''}`) : ''}</dl><p class="muted" style="margin:6px 0 0">${h((d.reasons || []).join(' '))}</p>`; break;
    case 'conclusion':
      body = `<p style="margin:0 0 6px">${h(d.statement)}</p><dl class="kv">${kv('Verdict', verdictChip(d.verdict))}${d.evidence_support ? kv('Evidence support', d.evidence_support.estimable ? `${h(d.evidence_support.level)} · ${d.evidence_support.score}/100` : 'not estimable') : ''}</dl><ul style="margin:6px 0 0;padding-left:18px">${(d.reasons || []).map((r) => `<li>${h(r)}</li>`).join('')}</ul>`; break;
    case 'source':
      body = d.file_id ? `<p style="margin:0"><a class="src-link" data-file="${h(d.file_id)}">Open ${h(d.name)}</a></p>` : `<p style="margin:0">${h(d.name)}</p>`; break;
    case 'location':
      body = `<dl class="kv">${kv('File', h(d.file_name))}${kv('Locator', `<span class="mono">${h(d.locator)}</span>`)}${d.context ? kv('Row / column', h([d.context.row_label, d.context.column_header].filter(Boolean).join(' · '))) : ''}${d.context && d.context.formula ? kv('Formula in file', `<span class="mono">=${h(d.context.formula)}</span>`) : ''}</dl>${d.text ? `<div class="snippet">${h(d.text)}</div>` : ''}`; break;
    case 'prediction':
      body = `<dl class="kv">${kv('Target', h(d.target))}${kv('Predicted', fmtNum(d.predicted_value, d.unit))}${kv('Range', d.low !== undefined && d.low !== null ? `${fmtNum(d.low, d.unit)} – ${fmtNum(d.high, d.unit)}` : '—')}${kv('Derivation', stChip(d.status))}${kv('Derived from', h(d.derived_from || '—'))}</dl>${d.note ? `<p class="muted">${h(d.note)}</p>` : ''}`; break;
    case 'outcome':
      body = `${rangeViz(d.comparison)}<dl class="kv">${kv('Verification', stChip(d.verification))}${kv('Error', `${fmtNum(d.comparison.error)} (${(d.comparison.pct_error * 100).toFixed(1)}%)`)}</dl>${(d.comparison.attribution.established || []).map((x) => `<div class="item bad">${h(x)}</div>`).join('')}${(d.comparison.attribution.possible || []).map((x) => `<div class="item warn">${h(x)}</div>`).join('')}`; break;
    case 'contradiction':
      body = `<p style="margin:0 0 4px">${h(d.description)}</p><div class="muted">${h(d.type.replace(/_/g, ' '))} · ${h(d.severity)}</div>`; break;
    case 'missing':
      body = `<p style="margin:0 0 4px">${h(d.text)}</p><div class="muted">${h(d.materiality)} materiality · ${h(d.origin)}</div>`; break;
    case 'assumption':
      body = `<p style="margin:0 0 4px">${h(d.text)}</p><div class="muted">${h(d.impact || 'unrated')} impact${d.basis ? ` · ${h(d.basis)}` : ''}</div>`; break;
    case 'constraint':
      body = `<p style="margin:0 0 6px">${h(d.description)}</p><dl class="kv">${kv('Status', stChip(d.status))}${d.evaluation && d.evaluation.left !== undefined ? kv('Evaluation', `${fmtNum(d.evaluation.left)} ${h(d.evaluation.op || '')} ${fmtNum(d.evaluation.right)}`) : ''}${kv('Origin', h(d.origin))}${d.quote ? kv('Quote', `“${h(d.quote)}”`) : ''}</dl>`; break;
  }
  const el = $('#node-detail');
  el.innerHTML = `<div class="type">${h(TYPE_LABEL[n.type] || n.type)}</div><h4>${h(n.label)}</h4>${body}${inc.length ? `<div class="rel-h">Comes from</div><div class="rel">${relBtns(inc, 'source')}</div>` : ''}${out.length ? `<div class="rel-h">Leads to</div><div class="rel">${relBtns(out, 'target')}</div>` : ''}${quiet ? '<p class="muted" style="font-size:12px;margin:8px 0 0">Select any node in the graph to inspect it.</p>' : ''}`;
  $$('[data-node]', el).forEach((b) => b.onclick = () => showNode(b.dataset.node));
  bindSourceLinks(el);
  el.scrollTop = 0;
}

// ---------- file viewer ----------
function colIdx(L) { let n = 0; for (const ch of L.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }
function colL(i) { let s = ''; i += 1; while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); } return s; }
function parseRef(ref) {
  if (!ref) return null;
  let s = ref, sheet = null; const b = s.lastIndexOf('!');
  if (b >= 0) { sheet = s.slice(0, b).replace(/^'|'$/g, ''); s = s.slice(b + 1); }
  const [a, z] = s.split(':');
  const m1 = /^\$?([A-Z]+)\$?(\d+)$/i.exec(a || ''); if (!m1) return null;
  const m2 = z ? /^\$?([A-Z]+)\$?(\d+)$/i.exec(z) : m1;
  return { sheet, c1: colIdx(m1[1]), r1: +m1[2] - 1, c2: colIdx(m2[1]), r2: +m2[2] - 1 };
}

async function openFile(id, focus = {}) {
  let f;
  try { f = await api(`/api/files/${id}/preview`); } catch (e) { toast('This file is no longer available.', 'bad'); return; }
  const checks = f.checks || [];
  const flagged = new Set(checks.filter((c) => !c.ok && c.ref && /!/.test(c.ref)).map((c) => c.ref));
  const ref = parseRef(focus.cell || focus.range);
  let body = `<h3 style="display:flex;align-items:center;gap:10px">${fileIc(f.name)}<span>${h(f.name)}</span></h3><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0 12px">${f.status === 'ok' ? '<span class="chip ok">Read successfully</span>' : f.status === 'partial' ? '<span class="chip warn">Partly read</span>' : '<span class="chip bad">Could not be read</span>'}${f.ocr ? `<span class="ocr-badge">Read from scan · ${h(f.ocr.engine)} · ${f.ocr.mean_conf}% mean confidence</span>` : ''}</div>`;
  const shownIssues = f.issues.filter((i) => !(f.ocr && /^Read by text recognition/.test(i)));
  if (shownIssues.length) body += shownIssues.map((i) => `<div class="item ${f.status === 'failed' ? 'bad' : 'warn'}">${h(i)}</div>`).join('');
  if (checks.length) body += `<h4 style="margin:12px 0 6px">Integrity checks <span class="muted" style="font-weight:400">computed directly from the file</span></h4>${checks.map((c) => `<div class="item ${c.ok ? 'ok' : c.severity === 'info' ? 'warn' : 'bad'}">${h(c.message)}</div>`).join('')}`;
  for (const s of f.sheets) {
    const hl = (r, c) => ref && (!ref.sheet || ref.sheet === s.name) && r >= ref.r1 && r <= ref.r2 && c >= ref.c1 && c <= ref.c2;
    const quoted = /[^A-Za-z0-9_]/.test(s.name) ? `'${s.name}'` : s.name;
    body += `<h4 style="margin:14px 0 6px">${h(s.name)} <span class="muted" style="font-weight:400">${s.nrows} rows × ${s.ncols} columns</span></h4><div class="sheet-wrap"><table class="sheet"><thead><tr><th></th>${Array.from({ length: s.ncols }, (_, c) => `<th>${colL(c)}</th>`).join('')}</tr></thead><tbody>${s.rows.map((row, r) => `<tr><th>${r + 1}</th>${Array.from({ length: s.ncols }, (_, c) => `<td class="${hl(r, c) ? 'hl' : ''} ${flagged.has(`${quoted}!${colL(c)}${r + 1}`) ? 'flag' : ''}" ${hl(r, c) && r === ref.r1 && c === ref.c1 ? 'id="focus-cell"' : ''}>${h(row[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>${s.nrows > s.rows.length ? `<div class="muted" style="font-size:12px;margin-top:4px">First ${s.rows.length} rows shown.</div>` : ''}`;
  }
  for (const p of f.pages) {
    body += `<h4 style="margin:14px 0 6px">Page ${p.n}</h4>${p.lines.length ? `<div class="page-lines">${p.lines.map((l, i) => { const on = focus.page === p.n && focus.line === i + 1; const cf = p.conf ? p.conf[i] : null; return `<div class="${on ? 'hl' : ''} ${cf !== null && cf < 70 ? 'low' : ''}" ${on ? 'id="focus-cell"' : ''}><span class="ln">L${i + 1}</span>${h(l)}${cf !== null && cf !== undefined ? `<span class="cf">${Math.round(cf)}%</span>` : ''}</div>`; }).join('')}</div>` : '<div class="muted">No readable text on this page.</div>'}`;
  }
  body += `<div style="margin-top:16px;display:flex;justify-content:flex-end"><button class="btn sm" id="del-file">Delete this file</button></div>`;
  $('#modal-body').innerHTML = body;
  $('#modal').hidden = false;
  const fc = $('#focus-cell'); if (fc) fc.scrollIntoView({ block: 'center', inline: 'center' });
  $('#del-file').onclick = async () => {
    const btn = $('#del-file');
    if (btn.dataset.confirm !== '1') { btn.dataset.confirm = '1'; btn.textContent = 'Click again to delete permanently'; btn.style.color = 'var(--bad)'; return; }
    await api(`/api/files/${id}`, { method: 'DELETE' });
    $('#modal').hidden = true; toast('File deleted'); refreshLists();
  };
}

// ---------- layout ----------
function setView(v) {
  $('#app').dataset.view = v;
  $$('#mobile-nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  if (v === 'decision') { $('#nav-dot').hidden = true; if (!$('#tab-graph').hidden) requestAnimationFrame(() => state.cy && state.cy.resize()); }
}
const openSide = () => $('#app').classList.add('side-open');
const closeSide = () => $('#app').classList.remove('side-open');

// ---------- init ----------
$('#composer').addEventListener('submit', send);
$('#input').addEventListener('input', autosize);
$('#input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); send(); } });
$('#input').addEventListener('paste', (e) => { const files = [...(e.clipboardData && e.clipboardData.files || [])]; if (files.length) { e.preventDefault(); uploadFiles(files); } });
$('#attach-btn').onclick = () => $('#file-input').click();
$('#side-upload').onclick = () => { setView('chat'); closeSide(); $('#file-input').click(); };
$('#file-input').onchange = (e) => { uploadFiles(e.target.files); e.target.value = ''; };
$$('.tabs button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
$$('#mobile-nav button').forEach((b) => b.onclick = () => setView(b.dataset.view));
$('#menu-btn').onclick = openSide;
$('#side-close').onclick = closeSide;
$('#scrim').onclick = closeSide;
$('#dl-trace').onclick = () => download('trace');
$('#dl-report').onclick = () => download('report');
$('#copy-trace').onclick = async () => { if (!state.traceObj) return; try { await navigator.clipboard.writeText(JSON.stringify(state.traceObj, null, 2)); toast('Trace copied'); } catch { toast('Copy is not available here — use the Trace download.', 'bad'); } };
$$('#trace-mode button').forEach((b) => b.onclick = () => { $$('#trace-mode button').forEach((x) => x.classList.toggle('on', x === b)); $('#trace-read').hidden = b.dataset.mode !== 'read'; $('#trace-pre').hidden = b.dataset.mode !== 'json'; });
$('#insp-expand').onclick = () => { const on = $('#app').classList.toggle('insp-wide'); $('#insp-expand').title = on ? 'Narrow panel' : 'Widen panel'; setTimeout(() => { state.cy && state.cy.resize(); }, 260); };
$('#g-expand').onclick = () => { const on = $('#graph-wrap').classList.toggle('full'); $('#g-expand span').textContent = on ? 'Close' : 'Expand'; if (on) $('#graph-wrap').appendChild($('#node-detail')); else $('#tab-graph').appendChild($('#node-detail')); setTimeout(() => { state.cy && state.cy.resize(); state.g3 && state.g3.fit(); }, 60); };
$('#g-fit').onclick = () => { if (state.graphMode === '3d' && state.g3) { state.g3.select(null); state.g3.fit(); showNode('conclusion', true); } else if (state.cy) { state.cy.elements().removeClass('faded hl').unselect(); state.cy.fit(undefined, 30); } };
$$('#g-mode button').forEach((b) => b.onclick = () => { if (b.dataset.mode === '3d' && !state.g3) { toast('3D needs WebGL, which this browser does not provide. Showing 2D.', 'bad'); return; } state.graphMode = b.dataset.mode; $$('#g-mode button').forEach((x) => x.classList.toggle('on', x === b)); renderGraph(); });
$('#modal-close').onclick = () => ($('#modal').hidden = true);
$('#modal').onclick = (e) => { if (e.target.id === 'modal') $('#modal').hidden = true; };
// ---------- Audit Rules & Financial Disclaimer (read-only overlays; never touch workspace state) ----------
const RULE_ST = { implemented: ['Implemented', 'ok'], limited: ['Limited', 'warn'], unavailable: ['Not available', 'gap'] };
let rulesLoaded = null, lastFocus = null;
function renderRules(m) {
  $('#rules-nav').innerHTML = m.categories.map((c, i) => `<button data-cat="${h(c.id)}" class="${i ? '' : 'on'}">${h(c.title)}</button>`).join('');
  $('#rules-body').innerHTML = `<div class="rp-intro"><p>${h(m.principle)}</p><div class="rp-legend">${Object.entries(m.statuses).map(([k, t]) => `<span><span class="rs ${RULE_ST[k][1]}">${RULE_ST[k][0]}</span>${h(t)}</span>`).join('')}</div></div>` +
    m.categories.map((c) => `<section class="rp-cat" id="rc-${h(c.id)}"><h4>${h(c.title)}</h4><p class="rp-sum">${h(c.summary)}</p>` +
      c.rules.map((r) => `<div class="rule ${r.status}"><div class="rule-top"><b>${h(r.name)}</b><span class="rs ${RULE_ST[r.status][1]}">${RULE_ST[r.status][0]}</span></div><dl>` +
        (r.purpose ? `<dt>Purpose</dt><dd>${h(r.purpose)}</dd>` : '') +
        `<dt>${r.status === 'unavailable' ? 'Note' : 'Method'}</dt><dd>${h(r.method)}</dd>` +
        (r.fails ? `<dt>If it fails</dt><dd>${h(r.fails)}</dd>` : '') + `</dl></div>`).join('') + `</section>`).join('');
}
async function openRules() {
  lastFocus = document.activeElement;
  $('#rules').hidden = false;
  requestAnimationFrame(() => $('#rules').classList.add('open'));
  $('#rules-close').focus();
  if (!rulesLoaded) {
    try { rulesLoaded = await api('/api/rules'); renderRules(rulesLoaded); }
    catch (e) { $('#rules-body').innerHTML = `<p class="t-bad">Could not load the audit rules: ${h(e.message)}</p>`; }
  }
}
function closeRules() {
  const o = $('#rules'); if (o.hidden) return;
  o.classList.remove('open'); setTimeout(() => { o.hidden = true; }, 200);
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
function openDisclaimer() { lastFocus = document.activeElement; $('#disclaimer').hidden = false; $('#disc-ok').focus(); }
function closeDisclaimer() { const o = $('#disclaimer'); if (o.hidden) return; o.hidden = true; if (lastFocus && lastFocus.focus) lastFocus.focus(); }
$('#rules-btn').onclick = openRules;
$('#rules-close').onclick = closeRules;
$('#rules').addEventListener('click', (e) => { if (e.target.id === 'rules') closeRules(); });
$('#rules-nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-cat]'); if (!b) return;
  const sec = $('#rc-' + b.dataset.cat), body = $('#rules-body');
  if (sec) body.scrollTo({ top: sec.offsetTop - body.offsetTop - 8, behavior: 'smooth' });
});
$('#rules-body').addEventListener('scroll', () => {
  const body = $('#rules-body'); let cur = null;
  $$('.rp-cat', body).forEach((s) => { if (s.offsetTop - body.offsetTop - 40 <= body.scrollTop) cur = s.id.slice(3); });
  if (!cur) { const f = $('.rp-cat', body); cur = f && f.id.slice(3); }
  $$('#rules-nav button').forEach((b) => b.classList.toggle('on', b.dataset.cat === cur));
});
$('#disclaimer-btn').onclick = openDisclaimer;
$('#disc-close').onclick = closeDisclaimer;
$('#disc-ok').onclick = closeDisclaimer;
$('#disclaimer').addEventListener('click', (e) => { if (e.target.id === 'disclaimer') closeDisclaimer(); });

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && (!$('#disclaimer').hidden || !$('#rules').hidden)) { closeDisclaimer(); closeRules(); return; } if (e.key === 'Escape') { $('#modal').hidden = true; $('#menu').hidden = true; closeSide(); if ($('#graph-wrap').classList.contains('full')) $('#g-expand').click(); } });
$('#new-chat').onclick = newChat;
let eraseArmed = 0;
$('#erase').onclick = async () => {
  if (state.busy) return;
  if (Date.now() - eraseArmed > 4000) { eraseArmed = Date.now(); toast('This permanently deletes all files, chats, decisions and outcomes in this workspace. Click again to confirm.', 'bad'); return; }
  eraseArmed = 0;
  try {
    await api('/api/workspace/erase', { method: 'POST' });
    WS = newKey(); localStorage.setItem('fde.ws', WS);
    state.messages = []; state.pending = []; state.chatTok++;
    setActiveChat(null); clearInspector();
    await refreshLists(); renderThread(); renderAttachRow(); closeSide();
    toast('All workspace data was erased');
  } catch (e) { toast(e.message, 'bad'); }
};
const chat = $('#chat');
let dragDepth = 0;
chat.addEventListener('dragenter', (e) => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('#drop').hidden = false; e.preventDefault(); } });
chat.addEventListener('dragover', (e) => e.preventDefault());
chat.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop').hidden = true; });
chat.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('#drop').hidden = true; uploadFiles(e.dataTransfer.files); });
window.addEventListener('resize', () => state.cy && state.cy.resize());

async function initScenes() {
  let S = null;
  try { S = await import('/scene3d.js'); } catch (e) { console.warn('3D unavailable', e); }
  if (S && S.webglAvailable()) {
    try { state.stage3dEl = document.createElement('div'); state.stage3dEl.className = 'stage-3d'; state.stage3d = new S.StageScene(state.stage3dEl); } catch (e) { console.warn('Stage scene failed', e); state.stage3d = null; }
    try { state.g3 = new S.Graph3D($('#g3d'), { onSelect: (id) => showNode(id) }); } catch (e) { console.warn('3D graph failed', e); }
  }
  if (!state.g3) { state.graphMode = '2d'; $$('#g-mode button').forEach((x) => x.classList.toggle('on', x.dataset.mode === '2d')); }
  const hook = window.bash && window.bash.preview && window.bash.preview.onCapture;
  if (hook) window.bash.preview.onCapture(async ({ capture }) => { state.stage3d && state.stage3dEl.isConnected && state.stage3d.render(); state.g3 && !$('#tab-graph').hidden && state.g3.render(); capture(); });
}

(async () => {
  await initScenes();
  api('/api/engine').then((e) => { state.engineInfo = e; setEngineStatus(null); }).catch(() => {});
  let active = null;
  try {
    await refreshLists();
    const saved = localStorage.getItem(`fde.chat.${WS}`);
    const job = await api('/api/jobs/active').catch(() => ({ job: null }));
    // reopen the chat that was active (or the one with an analysis still running), else the most recent
    active = (job.job && job.chat_id) || (state.chats.some((c) => c.id === saved) ? saved : state.chats[0] && state.chats[0].id) || null;
    if (job.job && job.chat_id === active) {
      state.busy = true; $('#send').disabled = true;
      state.running = { chatId: active, userMsg: { role: 'user', content: '', meta: {}, created_at: '' }, since: '9999', proc: new Proc('analysis'), result: null };
      runJob(job.job, state.running);
    }
    await loadChat(active);
  } catch (e) {
    state.messages = [{ role: 'assistant', content: `Could not load the workspace: ${e.message}`, meta: { kind: 'error' } }];
    renderThread();
  }
})();
})();
