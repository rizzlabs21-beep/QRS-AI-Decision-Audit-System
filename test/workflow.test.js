// Tests for the decision workflow: conflicts, audit effect, evidence typing, outcome feedback and model time limits.
// Deterministic; the model is replaced by fixed analyses and by a local fake server. Run: node test/workflow.test.js
const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qrs-wf-'));
const { runAuditUnverified: runAudit } = require('../server/audit');
const { explainDecision, stanceOf } = require('../server/explain');
const { compareDecision, trackRecord, applyTrackRecord } = require('../server/feedback');
const { parseFile } = require('../server/parsers');
const { integrityChecks } = require('../server/sources');

let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log(`  ✔ ${name}`); } catch (e) { fail++; console.log(`  ✖ ${name}\n     ${e.message}`); } }

// the demo documents, parsed exactly as the server does
async function demoFiles() {
  const dir = path.join(__dirname, '..', 'samples', 'demo');
  const out = [];
  for (const name of fs.readdirSync(dir).filter((n) => /^DEMO_.*\.txt$/.test(n)).sort()) {
    const p = await parseFile(path.join(dir, name), name);
    const f = { id: `f_${name.replace(/\W/g, '')}`, name, kind: p.kind, status: p.status, issues: p.issues || [], extract: { pages: p.pages, sheets: p.sheets }, created_at: '2026-12-01T00:00:00Z' };
    f.checks = integrityChecks(f);
    out.push(f);
  }
  return out;
}
const fileFact = (id, label, metric, value, file, line, quote, raw) => ({ id, label, metric, period: '2025', value, raw_value: raw || String(value), scale: 1, source: { type: 'file', file_id: file.id, locator: `p.1 L${line}`, row_label: quote.split(':')[0], quote } });

(async () => {
  const files = await demoFiles();
  const F = Object.fromEntries(files.map((f) => [f.name.replace(/^DEMO_|\.txt$/g, ''), f]));
  const base = (extra = {}) => ({
    facts: [
      fileFact('F1', 'Average monthly revenue (deposits)', 'monthly_revenue', 18000, F.bank_statements_summary, 5, 'Average monthly revenue (deposits): $18,000', '$18,000'),
      fileFact('F2', 'Annual revenue reported', 'annual_revenue', 120000, F.tax_return_2025, 5, 'Annual revenue reported: $120,000', '$120,000'),
      fileFact('F3', 'Credit score', 'credit_score', 720, F.credit_report, 4, 'Credit score: 720'),
      fileFact('F4', 'One-time transfer deposits', 'count', 2, F.bank_note, 4, 'Two large deposits in the statement period were one-time transfers, not operating revenue.', 'Two'),
    ],
    calculations: [{ id: 'C1', description: 'Annualised bank revenue', expression: 'F1*12', claimed_result: 216000, metric: 'annual_revenue', period: '2025' }],
    claims: [{ id: 'CL1', text: 'Manual review is needed', kind: 'recommendation', supported_by: ['C1', 'F2'] }],
    missing_information: [{ id: 'M1', text: 'Requested loan amount', materiality: 'high', effect: 'Repayment capacity cannot be assessed.' }, { id: 'M2', text: 'Existing debt obligations', materiality: 'high' }],
    conclusion: { statement: 'Defer to manual review.', type: 'recommendation', stance: 'defer', rationale: 'Revenue sources conflict.', depends_on: ['CL1'] },
    ...extra,
  });
  const audit = (analysis, reply = '') => runAudit({ analysis, files, userTexts: ['q'], replyText: reply });
  const decision = (analysis, a) => ({ id: 'd1', seq: 1, created_at: '2026-12-03T00:00:00Z', question: 'Loan?', category: 'credit_risk', analysis, audit: a, trace: { inputs: { files: files.map((f) => ({ id: f.id, name: f.name })) } }, confidence: { evidence: require('../server/confidence').evidenceSupport(a), calibration: { applied: false, adjustments: [], explanation: 'none' }, historical: { description: '' } } });

  console.log('Evidence from the demo documents');
  const a0 = audit(base());
  await t('every demo figure is found at its cited line, including a count written as a word ("Two")', () => {
    for (const f of a0.facts) assert.equal(f.status, 'verified', `${f.id}: ${f.status} ${f.notes.join(' ')}`);
  });
  await t('evidence items carry type, source name, document date, location and excerpt', () => {
    const x = explainDecision(decision(base(), a0), files);
    const i = x.evidence_items.find((e) => e.id === 'F2');
    assert.equal(i.evidence_type, 'extracted');
    assert.equal(i.source_name, 'DEMO_tax_return_2025.txt');
    assert.equal(i.source_date.value, '2026-03-10');
    assert.equal(i.location, 'page 1, line 5');
    assert.match(i.excerpt, /\$120,000/);
    assert.equal(x.evidence_items.find((e) => e.id === 'C1').evidence_type, 'inferred');
    assert.equal(x.synthetic_demo, true);
  });

  console.log('Conflicting evidence');
  await t('an undeclared conflict (monthly × 12 vs annual) is found by the audit and blocks Supported', () => {
    const c = a0.conflicts.find((v) => v.status === 'confirmed');
    assert(c && c.declared === false && c.difference === 96000, JSON.stringify(a0.conflicts));
    assert.notEqual(a0.verdict, 'Supported');
  });
  const a1 = audit(base({ conflicts: [{ id: 'V1', between: ['C1', 'F2'], description: 'bank vs tax', handling: 'keep both, request transfer amounts' }] }));
  await t('a declared conflict is confirmed by recomputation and listed once, with both handlings', () => {
    const x = explainDecision(decision(base(), a1), files);
    assert.equal(x.conflicts.length, 1, JSON.stringify(x.conflicts.map((v) => v.id)));
    const v = x.conflicts[0];
    assert.equal(v.status, 'confirmed'); assert.equal(v.difference, 96000); assert.equal(+v.difference_pct.toFixed(1), 80);
    assert.match(v.handling_by_analysis, /request transfer amounts/);
    assert.match(v.handling_by_audit, /Unresolved/);
  });
  await t('a declared conflict between equal values is rejected, not reported', () => {
    const a = audit(base({ calculations: [{ id: 'C1', description: 'x', expression: 'F2*1', claimed_result: 120000 }, { id: 'C2', description: 'y', expression: 'F1*12', claimed_result: 216000 }], conflicts: [{ id: 'V1', between: ['C1', 'F2'] }] }));
    const v = a.conflicts.find((c) => c.id === 'V1');
    assert.equal(v.status, 'not_independent');
  });
  await t('a conflict that is only a rounding difference is not confirmed', () => {
    const an = base({ facts: [...base().facts, { id: 'F5', label: 'Revenue (rounded)', metric: 'x', value: 120000.4, raw_value: '120,000.4', source: { type: 'user_message', quote: 'q' } }], conflicts: [{ id: 'V1', between: ['F5', 'F2'] }] });
    const a = runAudit({ analysis: an, files, userTexts: ['Revenue was 120,000.4'], replyText: '' });
    assert.equal(a.conflicts.find((c) => c.id === 'V1').status, 'not_confirmed');
  });

  console.log('Audit effect on the recommendation');
  await t('an "approve" with conflicting evidence and missing information is not supported → manual review', () => {
    const an = base({ conclusion: { statement: 'Approve the loan.', type: 'recommendation', stance: 'favorable', depends_on: ['CL1'] } });
    const e = explainDecision(decision(an, audit(an)), files).audit_effect;
    assert.equal(e.status, 'overridden'); assert.equal(e.final_stance, 'defer');
    assert(e.findings.some((f) => /Conflicting evidence/.test(f)) && e.findings.some((f) => /Missing/.test(f)));
  });
  await t('a deferral backed by the findings is confirmed', () => {
    const e = explainDecision(decision(base(), a0), files).audit_effect;
    assert.equal(e.status, 'confirmed'); assert.equal(e.final_stance, 'defer');
  });
  await t('missing information states its effect on the score and verdict', () => {
    const m = explainDecision(decision(base(), a0), files).missing_information.find((x) => x.id === 'M1');
    assert.match(m.effect_on_decision, /−10 evidence points/); assert.equal(m.effect_by_analysis, 'Repayment capacity cannot be assessed.');
  });
  await t('the model\'s self-stated confidence is detected and marked as not used', () => {
    const a = audit(base(), '**Defer.** Confidence in this routing is moderate to high.');
    assert.equal(a.self_confidence.length, 1);
    const c = explainDecision(decision(base(), a), files).confidence;
    assert.match(c.model_self_reported[0], /moderate to high/); assert.match(c.how_it_is_produced, /not a probability/);
  });
  await t('an identifier such as file_919b… in the answer is not reported as an untraced figure', () => {
    assert.equal(audit(base(), 'See file_919b9ad1c4 p.1 L4.').untraced.length, 0);
  });
  await t('older decisions without a stance: read from the wording', () => {
    assert.equal(stanceOf({ conclusion: { statement: 'Route to manual review.' } }).value, 'defer');
    assert.equal(stanceOf({ conclusion: { statement: 'Approve the loan.' } }).value, 'favorable');
    assert.equal(stanceOf({ conclusion: { statement: 'Do not approve; decline.' } }).value, 'unfavorable');
  });

  console.log('Outcome feedback');
  const dec = (stance, verdict) => ({ ...decision(base(), a0), analysis: { ...base(), conclusion: { statement: '', stance } }, audit: { ...a0, verdict } });
  await t('labels: true positive, false positive, false negative, unsupported conclusion, deferred', () => {
    assert.equal(compareDecision(dec('favorable', 'Supported'), 'favorable').error_type, 'correct');
    assert.equal(compareDecision(dec('favorable', 'Supported'), 'unfavorable').error_type, 'false_positive');
    assert.equal(compareDecision(dec('unfavorable', 'Supported'), 'favorable').error_type, 'false_negative');
    const u = compareDecision(dec('favorable', 'Insufficient Evidence'), 'unfavorable');
    assert.equal(u.error_type, 'unsupported_conclusion'); assert.equal(u.call, 'false_positive');
    assert(u.attribution.some((f) => f.kind === 'contradiction') && u.attribution.some((f) => f.kind === 'missing_information'));
    assert.equal(compareDecision(dec('defer', 'Partially Supported'), 'unfavorable').error_type, 'deferred');
  });
  await t('an error after a Supported verdict says the audit missed it', () => {
    const c = compareDecision(dec('favorable', 'Supported'), 'unfavorable');
    assert.match(c.audit_assessment, /miss by the audit/);
  });
  await t('track record: latest report per decision counts; three wrong calls lower future evidence support', () => {
    const rec = (id, et, call) => ({ decision_id: id, category: 'credit_risk', comparison: { error_type: et, call, audit_verdict: 'Partially Supported' } });
    const rows = [rec('a', 'correct', 'true_positive'), rec('a', 'false_positive', 'false_positive'), rec('b', 'unsupported_conclusion', 'false_positive'), rec('c', 'false_negative', 'false_negative'), rec('d', 'deferred', null)];
    const tr = trackRecord(rows, 'credit_risk');
    assert.equal(tr.outcomes, 4); assert.equal(tr.decided, 3); assert.equal(tr.correct, 0); assert.equal(tr.deferred, 1); assert.equal(tr.sufficient, true);
    const cal = { applied: false, adjustments: [], calibrated_level: 'Moderate' };
    const n = applyTrackRecord(cal, { estimable: true, level: 'Moderate' }, tr);
    assert(n.applied); assert.equal(cal.calibrated_level, 'Weak');
    const cal2 = { applied: false, adjustments: [], calibrated_level: 'Moderate' };
    assert(!applyTrackRecord(cal2, { estimable: true, level: 'Moderate' }, trackRecord(rows.slice(0, 1))).applied, 'one outcome is not enough');
  });

  console.log('Model time limits');
  const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => { if (req.url.includes('500')) { res.writeHead(500); res.end('x'); } else { res.writeHead(200); res.write('{"choices":'); } }); });
  await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port;
  for (const k of Object.keys(require.cache)) if (k.endsWith(path.join('server', 'llm.js'))) delete require.cache[k];
  process.env.LLM_URL = `http://127.0.0.1:${port}`;
  const llm = require('../server/llm');
  await t('a response that stalls after its headers is aborted at the time limit', async () => {
    const t0 = Date.now();
    await assert.rejects(llm.chatStructured([{ role: 'user', content: 'x' }], { timeoutMs: 1500, totalMs: 4000 }), (e) => e.kind === 'timeout');
    assert(Date.now() - t0 < 4500, `took ${Date.now() - t0} ms`);
  });
  await t('an HTTP error becomes a clear, typed error', async () => {
    process.env.LLM_URL = `http://127.0.0.1:${port}/500`;
    for (const k of Object.keys(require.cache)) if (k.endsWith(path.join('server', 'llm.js'))) delete require.cache[k];
    await assert.rejects(require('../server/llm').chatStructured([{ role: 'user', content: 'x' }], { timeoutMs: 1500, totalMs: 3000 }), (e) => e.kind === 'http' && /HTTP 500/.test(e.message));
  });
  srv.close();

  console.log(`\n${pass} checks passed${fail ? `, ${fail} FAILED` : ''}.`);
  process.exit(fail ? 1 : 0);
})();
