// Compare recorded predictions with reported actual outcomes. Deterministic.
const { resolveTable, resolveDocument, fmt } = require('./sources');
const { numbersInText, parseNumber } = require('./parsers');
const { reliabilityStats, describeReliability } = require('./confidence');

function verifyActual(spec, userText, filesById) {
  const value = typeof spec.actual_value === 'number' ? spec.actual_value : parseNumber(spec.actual_value);
  const src = spec.source || {};
  const ev = { claimed_actual: value, source_type: src.type || 'user_message', notes: [] };
  if (value === null) return { status: 'invalid', ev: { ...ev, notes: ['No numeric actual value was given.'] } };
  let docStatus = null;
  if (src.file_id) {
    const f = filesById[src.file_id];
    ev.file_name = f ? f.name : null; ev.locator = src.locator;
    if (!f || f.status === 'failed') { docStatus = 'not_found'; ev.notes.push('The cited file is unavailable or unreadable.'); }
    else {
      const scale = Number(src.scale) > 0 ? Number(src.scale) : 1;
      const raw = value / scale;
      const r = f.kind === 'table' ? resolveTable(f, src.locator, src.aggregate, src.filter) : resolveDocument(f, src.locator, src.row_label, raw);
      if (r.ok && Math.abs(r.value - raw) <= Math.max(1e-9, Math.abs(raw) * 1e-6)) { docStatus = 'verified'; ev.cells = r.cells; ev.page = r.page; ev.line = r.line; ev.text = r.text; }
      else if (r.ok || r.reason === 'mismatch') { docStatus = 'mismatch'; ev.source_value = r.ok ? r.value * scale : null; ev.notes.push(r.ok ? `The file shows ${fmt(r.value)}, not ${fmt(raw)}.` : r.note); }
      else { docStatus = 'not_found'; ev.notes.push(r.note); }
    }
  }
  // number in user text?
  const inText = (() => {
    const nums = numbersInText(userText).map((n) => n.value);
    const re = /(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|m|mm|million|bn|b|billion)\b/gi;
    let m;
    while ((m = re.exec(userText))) { const b = parseNumber(m[1]); const u = m[2].toLowerCase(); if (b !== null) nums.push(b * (/^k|thousand/.test(u) ? 1e3 : /^(m|mm|million)$/.test(u) ? 1e6 : 1e9)); }
    return nums.some((n) => Math.abs(n - value) <= Math.max(1e-9, Math.abs(value) * 1e-9));
  })();
  ev.in_user_message = inText;
  if (docStatus === 'verified') return { status: 'document_verified', value, ev };
  if (docStatus === 'mismatch') return { status: 'disputed', value, ev };
  if (inText) { ev.notes.push('Reported by the user in chat; not matched to a document.'); return { status: 'user_reported', value, ev }; }
  ev.notes.push('The actual value could not be traced to the user message or a document.');
  return { status: 'untraced', value, ev };
}

function compare(pred, actual, decisionAudit) {
  const p = pred.predicted_value;
  const err = actual - p;
  const pct = actual !== 0 ? err / Math.abs(actual) : null;
  const hasRange = typeof pred.low === 'number' && typeof pred.high === 'number';
  const hit = hasRange ? actual >= pred.low && actual <= pred.high : pct !== null && Math.abs(pct) <= 0.05;
  let direction_correct = null;
  if (typeof pred.baseline_value === 'number' && pred.baseline_value !== p) {
    direction_correct = Math.sign(actual - pred.baseline_value) === Math.sign(p - pred.baseline_value);
  }
  const c = { predicted: p, low: pred.low ?? null, high: pred.high ?? null, actual, error: err, pct_error: pct, abs_pct_error: pct === null ? null : Math.abs(pct), hit, hit_rule: hasRange ? 'inside predicted range' : 'within ±5% of point forecast', direction_correct, baseline: pred.baseline_value ?? null };
  if (hasRange) c.range_miss = actual < pred.low ? actual - pred.low : actual > pred.high ? actual - pred.high : 0;
  // audit-corrected counterfactual
  const ap = decisionAudit && (decisionAudit.predictions || []).find((x) => x.id === pred.id);
  if (ap && typeof ap.recomputed_value === 'number' && Math.abs(ap.recomputed_value - p) > Math.abs(p) * 1e-6) {
    c.audit_corrected_prediction = ap.recomputed_value;
    c.audit_corrected_error = actual - ap.recomputed_value;
    c.audit_corrected_pct_error = actual !== 0 ? (actual - ap.recomputed_value) / Math.abs(actual) : null;
  }
  return c;
}

function attribute(pred, comp, decision, priorOutcomesSameCategory) {
  const audit = decision.audit;
  const established = [], possible = [];
  const chain = new Set();
  const calcMap = Object.fromEntries((audit.calculations || []).map((c) => [c.id, c]));
  const visit = (id) => { if (!id || chain.has(id)) return; chain.add(id); if (calcMap[id]) (calcMap[id].inputs || []).forEach((i) => visit(i.id)); };
  visit(pred.derived_from);
  for (const e of audit.errors || []) {
    if (e.established && (chain.has(e.ref) || e.ref === pred.id)) established.push(`${e.ref}: ${e.description} (${e.likely_cause})`);
  }
  if (comp.audit_corrected_prediction !== undefined) {
    const better = Math.abs(comp.audit_corrected_error) < Math.abs(comp.error);
    (better ? established : possible).push(`Using the audit-corrected derivation (${fmt(comp.audit_corrected_prediction)}) the error would have been ${fmt(comp.audit_corrected_error)} (${(comp.audit_corrected_pct_error * 100).toFixed(1)}%) instead of ${fmt(comp.error)} — the calculation error ${better ? 'contributed to' : 'did not explain'} the miss.`);
  }
  for (const f of (audit.facts || []).filter((x) => chain.has(x.id) && !['verified', 'verified_ocr', 'verified_weak'].includes(x.status))) possible.push(`Input ${f.id} (${f.label}) was ${f.status.replace(/_/g, ' ')} at decision time.`);
  for (const aid of pred.assumptions || []) {
    const a = (audit.assumptions || []).find((x) => x.id === aid);
    if (a) possible.push(`Assumption ${a.id} (${a.impact || 'unrated'} impact): "${a.text}" — the miss suggests it may not have held.`);
  }
  const sameDir = priorOutcomesSameCategory.filter((o) => o.comparison && typeof o.comparison.pct_error === 'number');
  if (sameDir.length >= 2) {
    const signs = [...sameDir.map((o) => Math.sign(o.comparison.pct_error)), Math.sign(comp.pct_error)];
    if (signs.every((s) => s === signs[0]) && signs[0] !== 0) possible.push(`Systematic bias: the last ${signs.length} comparable predictions all ${signs[0] > 0 ? 'under' : 'over'}-estimated the actual value.`);
  }
  return { established, possible, note: established.length ? 'Established errors are backed by the original audit record.' : 'No established error explains this result; listed factors are possibilities, not proven causes.' };
}

function classOf(pred) {
  const m = String((pred && pred.metric) || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'other';
  return `${m}_forecast`;
}

function processOutcomes({ ws, specs, userText, files, db, messageId, idgen }) {
  const filesById = Object.fromEntries(files.map((f) => [f.id, f]));
  const decisions = db.allDecisions(ws);
  const results = [];
  for (const spec of specs || []) {
    const decision = decisions.find((d) => d.id === spec.decision_id) || decisions.find((d) => `D${d.seq}` === String(spec.decision_id).toUpperCase());
    if (!decision) { results.push({ ok: false, spec, error: `Decision ${spec.decision_id} was not found.` }); continue; }
    const pred = (decision.analysis.predictions || []).find((p) => p.id === spec.prediction_id);
    if (!pred) { results.push({ ok: false, spec, error: `Prediction ${spec.prediction_id} was not found in decision D${decision.seq}.` }); continue; }
    if (typeof pred.predicted_value !== 'number') { results.push({ ok: false, spec, error: `Prediction ${pred.id} has no numeric value to compare.` }); continue; }
    const ver = verifyActual(spec, userText, filesById);
    if (ver.status === 'invalid' || ver.status === 'untraced') { results.push({ ok: false, spec, error: ver.ev.notes.join(' '), verification: ver.status }); continue; }
    const cls = classOf(pred);
    const before = reliabilityStats(db.listOutcomes(ws), cls);
    const beforeAll = reliabilityStats(db.listOutcomes(ws));
    const comp = compare(pred, ver.value, decision.audit);
    const prior = db.listOutcomes(ws).filter((o) => o.category === cls && !(o.decision_id === decision.id && o.prediction_id === pred.id));
    comp.attribution = attribute(pred, comp, decision, prior.slice(-4));
    const prevSame = db.listOutcomes(ws).filter((o) => o.decision_id === decision.id && o.prediction_id === pred.id);
    const id = idgen('O');
    db.addOutcome({ id, workspace_id: ws, decision_id: decision.id, prediction_id: pred.id, category: cls, actual: ver.value, unit: spec.unit || pred.unit, verification: ver.status, evidence: ver.ev, comparison: comp, message_id: messageId });
    db.addEvent(ws, decision.id, 'outcome_recorded', { outcome_id: id, prediction_id: pred.id, verification: ver.status, supersedes_outcome: prevSame.length ? prevSame[prevSame.length - 1].id : null });
    const after = reliabilityStats(db.listOutcomes(ws), cls);
    const afterAll = reliabilityStats(db.listOutcomes(ws));
    db.addSnapshot(ws, id, cls, after);
    db.addSnapshot(ws, id, 'all', afterAll);
    results.push({ ok: true, outcome_id: id, decision_id: decision.id, decision_seq: decision.seq, category: cls, prediction: pred, verification: ver.status, evidence: ver.ev, comparison: comp, reliability: { before, after, beforeAll, afterAll, change: describeChange(before, after) }, replaced_previous: prevSame.length > 0 });
  }
  return results;
}

function describeChange(before, after) {
  if (!after.n) return 'No usable outcomes.';
  if (!after.sufficient) return `${describeReliability(after)} Reliability remains uncertain.`;
  if (!before.sufficient) return `With ${after.n} outcomes the minimum history is now reached. ${describeReliability(after)}`;
  const d = after.hit_rate_posterior_mean - before.hit_rate_posterior_mean;
  const dm = after.mape - before.mape;
  const width = after.hit_rate_interval_90[1] - after.hit_rate_interval_90[0];
  const dir = Math.abs(d) < 0.02 ? 'is essentially unchanged' : d > 0 ? 'improved' : 'declined';
  return `Estimated hit rate ${dir} (${(before.hit_rate_posterior_mean * 100).toFixed(0)}% → ${(after.hit_rate_posterior_mean * 100).toFixed(0)}%); mean absolute error ${dm <= 0 ? 'fell' : 'rose'} from ${(before.mape * 100).toFixed(1)}% to ${(after.mape * 100).toFixed(1)}%.${width > 0.4 ? ` The estimate is still uncertain (90% interval spans ${(width * 100).toFixed(0)} points).` : ''}`;
}

module.exports = { processOutcomes, classOf };
