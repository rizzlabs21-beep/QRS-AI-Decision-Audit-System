// End-to-end demonstration against the running server and the real AI model.
// Run: node test/demo.js [baseUrl]   — creates a fresh workspace and prints what the application produced.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const BASE = process.argv[2] || 'http://localhost:3000';
const WS = crypto.randomBytes(24).toString('hex');
const H = { 'x-workspace': WS };
const dir = path.join(__dirname, '..', 'samples', 'files');

async function api(p, opts = {}) {
  const r = await fetch(BASE + p, { ...opts, headers: { ...H, ...(opts.json ? { 'content-type': 'application/json' } : {}) }, body: opts.json ? JSON.stringify(opts.json) : opts.body });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return t; }
}
const log = (...a) => console.log(...a);
async function chat(text) {
  log(`\n━━ USER: ${text}`);
  const t0 = Date.now();
  const r = await api('/api/chat', { method: 'POST', json: { text } });
  const m = r.message;
  log(`── reply (${((Date.now() - t0) / 1000).toFixed(0)}s):\n${m.content}`);
  const meta = m.meta || {};
  if (meta.decision) {
    const d = meta.decision;
    log(`── DECISION D${d.seq} [${d.category}] verdict=${d.verdict} evidence=${d.evidence.level}/${d.evidence.score} calibrated=${d.calibrated_level}`);
    const full = await api(`/api/decisions/${d.id}`);
    const a = full.decision.audit;
    log(`   facts ${a.stats.verified_facts}/${a.stats.chain_facts} verified · calcs ${a.stats.calcs_verified}/${a.stats.calcs} · errors ${a.errors.length} · contradictions ${a.contradictions.length} · missing ${a.missing.length}`);
    a.verdict_reasons.forEach((x) => log(`   reason: ${x}`));
    a.errors.forEach((e) => log(`   error [${e.type}${e.established ? '' : ', suspected'}] ${e.description}`));
    a.contradictions.forEach((x) => log(`   contradiction [${x.type}] ${x.description.slice(0, 200)}`));
    a.missing.filter((x) => x.materiality !== 'low').slice(0, 5).forEach((x) => log(`   missing [${x.materiality}] ${x.text.slice(0, 160)}`));
    a.predictions.forEach((p) => log(`   prediction ${p.id} ${p.target}: ${p.predicted_value} (${p.low}–${p.high}) ${p.status}`));
    log(`   historical: ${full.decision.confidence.historical.description}`);
    log(`   calibration: ${full.decision.confidence.calibration.explanation}`);
    (full.decision.confidence.calibration.calibrated_ranges || []).forEach((c) => log(`   calibrated ${c.id}: ${c.calibrated_low.toFixed(0)}–${c.calibrated_high.toFixed(0)} (${c.basis})`));
    log(`   graph: ${full.graph.nodes.length} nodes, ${full.graph.edges.length} edges; node types ${[...new Set(full.graph.nodes.map((n) => n.type))].join(',')}`);
    const trace = await api(`/api/decisions/${d.id}/trace.json`);
    log(`   trace: schema ${trace.schema}, ${trace.evidence.length} evidence items, ${trace.calculations.length} calculations, verdict ${trace.audit.verdict}`);
  }
  for (const o of meta.outcomes || []) {
    if (!o.ok) { log(`── OUTCOME not recorded: ${o.error}`); continue; }
    const c = o.comparison;
    log(`── OUTCOME D${o.decision_seq} ${o.prediction.id}: predicted ${c.predicted} (${c.low}–${c.high}) actual ${c.actual} → error ${(c.pct_error * 100).toFixed(1)}% ${c.hit ? 'HIT' : 'MISS'} [${o.verification}]`);
    (c.attribution.established || []).forEach((x) => log(`   established: ${x}`));
    (c.attribution.possible || []).forEach((x) => log(`   possible: ${x}`));
    log(`   reliability: ${o.reliability.change}`);
  }
  if (meta.audit_error) log(`── AUDIT ERROR ${meta.audit_error}`);
  if (meta.kind === 'error') log('── MODEL REQUEST FAILED');
  return meta;
}

(async () => {
  log(`workspace ${WS}`);
  // 1. chat-only question
  await chat('A company had revenue of $5.2 million and operating costs of $4.4 million last year. What is its operating margin, and does it meet our 12% operating margin target?');
  // 2. uploads
  const fd = new FormData();
  for (const f of ['northwind_financials_FY2022-2024.xlsx', 'northwind_annual_report_FY2024.pdf', 'blank_scan.pdf', 'scanned_bank_statement_Mar2025.pdf', 'trading_history_2025.csv', 'expenses_Q1_2025.csv']) fd.append('files', new Blob([fs.readFileSync(path.join(dir, f))]), f);
  const up = await api('/api/files', { method: 'POST', body: fd });
  log('\n━━ UPLOADS');
  up.files.forEach((f) => log(`   ${f.name}: ${f.status}${f.issues.length ? ' — ' + f.issues.join(' ') : ''}; failed checks: ${f.checks.filter((c) => !c.ok).map((c) => c.message).join(' | ') || 'none'}`));
  // 3–7. grounded analysis, deliberate errors, conflicts, verdict
  await chat("Assess Northwind's FY2024 profitability versus FY2023 and forecast FY2025 revenue. My analyst says FY2024 operating margin was 12.3%. Our policy: net margin must stay above 7%.");
  await chat('From my trading history, what is the total BUY notional, and are there any data problems I should know about?');
  await chat('What does the blank scan show? And what was the closing balance on the March 2025 bank statement?');
  // 9–10. predictions → outcomes → reliability
  await chat('Using the Q1 2025 expense records, forecast total expenses for April, May and June 2025 — one prediction per month with a range.');
  await chat('Actual expenses came in: April 2025 was $7,450, May 2025 was $9,900 and June 2025 was $6,100.');
  await chat('Now forecast total expenses for July 2025.');
  await chat('Northwind has now reported FY2025 revenue of $10.9 million.');
  const rel = await api('/api/reliability');
  log('\n━━ TRACK RECORD');
  log(`   overall: ${rel.overall.description}`);
  rel.categories.forEach((c) => log(`   ${c.category}: ${c.description}`));
  log(`   snapshots: ${rel.snapshots.filter((s) => s.category === 'all').map((s) => `${(s.stats.hit_rate_posterior_mean * 100).toFixed(0)}%/${s.stats.mape !== null ? (s.stats.mape * 100).toFixed(1) : '-'}%`).join(' → ')}`);
  log(`\nworkspace key for the browser: ${WS}`);
})().catch((e) => { console.error(e); process.exit(1); });
