// Tests for the calculation-accuracy fixes and the Python / Rust verification components.
// Needs the Rust verifier built (cargo build --release in verifier/) and the Python validator's
// dependencies (pip install -r requirements.txt). Run: node test/verify.test.js
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { parseFile } = require('../server/parsers');
const { integrityChecks } = require('../server/sources');
const { runAudit, runAuditUnverified, precisionTol, tolFor } = require('../server/audit');
const V = require('../server/verify');
const { markdownReport, buildTrace } = require('../server/report');

let pass = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('  ✔', name); } catch (e) { console.log('  ✖', name, '\n    ', e.message); process.exitCode = 1; } };
const fx = (n) => path.join(__dirname, 'fixtures', n);
async function load(id, file) {
  const p = await parseFile(file, path.basename(file));
  const f = { id, name: path.basename(file), kind: p.kind, status: p.status, issues: p.issues || [], extract: { sheets: p.sheets, pages: p.pages, ocr: p.ocr || null, validation: p.validation || null } };
  f.checks = p.status === 'failed' ? [] : integrityChecks(f);
  return f;
}
// a one-sheet table file built in memory: rows of [label, value]
const table = (id, rows, name = 'S') => {
  const f = { id, name: `${id}.xlsx`, status: 'ok', kind: 'table', issues: [], extract: { sheets: [{ name, rows: [['Item', 'FY2024'], ...rows], nrows: rows.length + 1, ncols: 2, formulas: {} }] } };
  f.checks = integrityChecks(f);
  return f;
};
const fact = (id, label, metric, value, file, cell) => ({ id, label, metric, period: 'FY2024', value, raw_value: String(value), source: { type: 'file', file_id: file, locator: `S!${cell}` } });
const audit = (analysis, files) => runAudit({ analysis: { claims: [], predictions: [], assumptions: [], missing_information: [], constraints: [], ...analysis }, files, userTexts: ['question'], replyText: '' });

(async () => {
  assert(fs.existsSync(V.RUST_BIN), `Rust verifier not built at ${V.RUST_BIN}`);

  console.log('Stated-precision rule (JavaScript, mirrored in Rust)');
  await t('half a unit of the last decimal', () => { assert.equal(precisionTol(14.24), 0.005); assert.equal(precisionTol(0.5), 0.05); });
  await t('whole numbers keep four significant digits', () => { assert.equal(precisionTol(812000), 50); assert.equal(precisionTol(3830000), 500); assert.equal(precisionTol(2830), 0.5); assert.equal(precisionTol(0), 0.5); });
  await t('exponent forms are read correctly', () => { assert.equal(precisionTol(5e-7), 0.5e-7); assert.equal(precisionTol(1e21), 0.5e18); }); // 1e21 has 22 digits; four are kept
  await t('no percentage allowance on large figures', () => assert(tolFor(6405000, 6410000) < 5000));
  await t('JavaScript and Rust tolerances agree on 60 figures', () => {
    const nums = [0, 1, 7, 16, 99.5, 14.24, 0.142, 812000, 3830000, 6405000, 4000000, 100000, 2830, 1.5e-3, 123456.789, 10240, 9310];
    for (let i = 0; i < 43; i++) nums.push(Math.round((i * 7919.37) % 100000 * 100) / 100);
    const r = V.rust('audit', { audit: { facts: [], calculations: nums.map((n, i) => ({ id: `C${i}`, expression: `${n} + ${2 * precisionTol(n) * 0.999}`, claimed: n, recomputed: n + 2 * precisionTol(n) * 0.999, status: 'verified' })), contradictions: [], errors: [], missing: [], assumptions: [], claims: [], constraints: [], predictions: [], untraced: [], chain: [], verdict: 'Partially Supported', stats: {}, conclusion: { dependency_status: [] } } });
    const bad = r.calculations.filter((c) => c.rust_status !== 'match');
    assert.equal(bad.length, 0, bad.map((c) => `${c.claimed}: ${c.rust_status}`).join(', '));
  });

  console.log('Calculation accuracy fixes');
  const f1 = table('f1', [['Revenue', 10240000], ['Operating expenses', 3830000], ['Net income', 812000]]);
  const f2 = table('f2', [['Net income', 809000]]);
  const base = { facts: [fact('F1', 'Revenue', 'revenue', 10240000, 'f1', 'B2'), fact('F2', 'Operating expenses', 'opex', 3830000, 'f1', 'B3')], conclusion: { statement: 'x', type: 'calculation', depends_on: ['C1'] } };
  await t('a result 5,000 off out of 6.4 million is an error (was accepted within 0.1%)', () => {
    const a = audit({ ...base, calculations: [{ id: 'C1', description: 'Revenue less opex', expression: 'F1-F2', claimed_result: 6405000 }] }, [f1]);
    assert.equal(a.calculations[0].status, 'error');
    assert.match(a.calculations[0].note, /understated by 5,000/);
  });
  await t('a last-digit rounding slip is noted, not an error', () => {
    const a = audit({ ...base, calculations: [{ id: 'C1', description: 'Opex share', expression: 'F2/F1*100', claimed_result: 37.41 }] }, [f1]); // exact 37.40234…
    assert.equal(a.calculations[0].status, 'verified');
    assert.match(a.calculations[0].note, /rounding slip/);
  });
  await t('an equality rule no longer passes 812,000 = 809,000 (was within 0.5%)', () => {
    const a = audit({ facts: [fact('F1', 'Net income', 'net_income_a', 812000, 'f1', 'B4'), fact('F2', 'Net income', 'net_income_b', 809000, 'f2', 'B2')], calculations: [], constraints: [{ id: 'K1', description: 'agree', check: { left: 'F1', op: '==', right: 'F2' } }], conclusion: { statement: 'x', depends_on: ['F1'] } }, [f1, f2]);
    assert.equal(a.constraints[0].status, 'violated');
  });
  await t('a tolerance stated in the rule is still honoured', () => {
    const a = audit({ facts: [fact('F1', 'Net income', 'net_income_a', 812000, 'f1', 'B4'), fact('F2', 'Net income', 'net_income_b', 809000, 'f2', 'B2')], calculations: [], constraints: [{ id: 'K1', description: 'agree within 1%', check: { left: 'F1', op: '==', right: 'F2', tolerance_pct: 1 } }], conclusion: { statement: 'x', depends_on: ['F1'] } }, [f1, f2]);
    assert.equal(a.constraints[0].status, 'satisfied');
  });
  await t('a 0.4% difference between two sources is a conflict (was ignored below 0.5%)', () => {
    const a = audit({ facts: [fact('F1', 'Net income', 'net_income', 812000, 'f1', 'B4'), fact('F2', 'Net income', 'net_income', 809000, 'f2', 'B2')], calculations: [], conclusion: { statement: 'x', depends_on: ['F1', 'F2'] } }, [f1, f2]);
    const x = a.contradictions.filter((c) => c.type === 'conflicting_sources');
    assert(x.length >= 1);
    assert.match(x.map((c) => c.description).join(' '), /3,000 (lower|higher)/);
  });

  console.log('Spreadsheet values');
  const cases = await load('fv', fx('validation_cases.xlsx'));
  const msg = (pred) => cases.checks.filter(pred).map((c) => c.message).join(' | ');
  await t('#DIV/0! is not read as the number 7', () => { const row = cases.extract.sheets[0].rows[10]; assert.equal(row[2], ''); assert.match(cases.issues.join(' '), /#DIV\/0!/); });
  await t('Python: error value, invalid number, text number, missing value', () => {
    const types = new Set(cases.checks.filter((c) => c.engine === 'python').map((c) => c.type));
    for (const k of ['error_value', 'invalid_number', 'number_as_text', 'missing_value', 'sum_includes_subtotal']) assert(types.has(k), `missing ${k}: ${[...types]}`);
  });
  await t('stale saved formula result reported once (by the total check), not again below it', () => {
    assert.match(msg((c) => c.check === 'total_sum' && !c.ok), /'Income Statement'!C8.*999.*879 higher/);
    assert(!cases.checks.some((c) => c.type === 'formula_result_mismatch' && c.ref === "'Income Statement'!C8"));
    assert(!cases.checks.some((c) => c.type === 'formula_result_mismatch' && c.ref === "'Income Statement'!C9"));
  });
  await t('section headings are not reported as missing values', () => assert(!/rows 5\b|rows 5,/.test(msg((c) => c.check === 'missing_values'))));
  await t('numbers stored as text are informational only', () => assert(cases.checks.filter((c) => c.type === 'number_as_text').every((c) => c.severity === 'info')));

  console.log('Accounting reconciliation (Rust)');
  await t('cash flow: wrong net change found with direction', () => {
    const c = cases.checks.find((x) => x.engine === 'rust' && x.ref === "'Cash Flow'!C5");
    assert(c && !c.ok && c.direction === 'overstated' && c.difference === 25, JSON.stringify(c));
  });
  await t('cash flow: closing balance failure linked to it, counted once', () => {
    const c = cases.checks.find((x) => x.engine === 'rust' && x.ref === "'Cash Flow'!C7");
    assert(c && !c.ok && c.severity === 'info' && c.derived_from.includes("'Cash Flow'!C5"), JSON.stringify(c));
  });
  await t('cash flow and balance sheet pass where they reconcile', () => {
    assert(cases.checks.find((x) => x.engine === 'rust' && x.ref === "'Cash Flow'!B5").ok);
    assert(cases.checks.find((x) => x.engine === 'rust' && x.ref === "'Cash Flow'!B7").ok);
  });
  await t('balance sheet failure is reported once (the statement rules already check it)', () => {
    const bs = cases.checks.filter((x) => x.ref === "'Balance Sheet'!C2" && !x.ok);
    assert.equal(bs.length, 1);
    assert.match(bs[0].message, /2,100 is 50 higher/);
  });

  console.log('Qualified labels, one-column statements and transaction detail');
  const qs = await load('fq', fx('qualified_statements.xlsx'));
  const find = (pred) => qs.checks.find(pred);
  await t('"Reported total costs (including COGS)" is checked with cost of sales included', () => {
    const c = find((x) => x.check === 'total_sum' && x.ref === "'Income Statement'!B8");
    assert(c && !c.ok && c.difference === -20 && c.direction === 'understated', JSON.stringify(c && c.message));
  });
  await t('operating income and net income inherit the misstated total, in order', () => {
    const oi = find((x) => x.check === 'propagated_error' && x.ref === "'Income Statement'!B9");
    assert(oi && oi.direction === 'overstated' && oi.recomputed === 275, JSON.stringify(oi));
    const ni = find((x) => x.check === 'propagated_error' && x.ref === "'Income Statement'!B12");
    assert(ni && ni.direction === 'overstated' && ni.recomputed === 200, JSON.stringify(ni));
  });
  await t('balance sheet imbalance reported once', () => {
    const bs = qs.checks.filter((x) => !x.ok && /^'Balance Sheet'!/.test(x.ref) && x.severity !== 'info');
    assert.equal(bs.length, 1, bs.map((x) => x.message).join(' | '));
    assert.match(bs[0].message, /640 is 20 lower/);
  });
  await t('cash flow: wrong net change, inherited closing cash, and the remaining gap to the balance sheet', () => {
    assert.equal(find((x) => x.ref === "'Cash Flow'!B6" && x.engine === 'rust').difference, 15);
    const closing = find((x) => x.ref === "'Cash Flow'!B8" && x.engine === 'rust');
    assert(closing.check === 'propagated_error' && closing.difference === 15, JSON.stringify(closing));
    const per = find((x) => x.ref === "'Cash Flow'!B9" && x.engine === 'rust');
    assert(!per.ok && per.remaining_difference === -5 && /Of this, 15 is carried over/.test(per.message), per.message);
  });
  await t('second header rows are not missing values', () => assert(!qs.checks.some((x) => x.check === 'missing_values')));
  await t('transactions: mismatch with revenue and a line with no detail', () => {
    const m = find((x) => x.type === 'detail_mismatch');
    assert(m && /1,200.*1,190 \(10 higher\)/.test(m.message), m && m.message);
    const nd = find((x) => x.type === 'no_detail');
    assert(nd && /Cost of sales/.test(nd.message) && nd.severity === 'info');
    assert.match(find((x) => x.check === 'detail_reconciliation').message, /^5 statement line/);
  });
  await t('transaction sums re-added by Rust agree with Python', () => {
    const cc = find((x) => x.check === 'cross_check' && x.engine === 'rust');
    assert(cc.ok && /0 disagreement/.test(cc.message), cc.message);
  });

  await t('two unrelated gaps of the same size are not credited to each other', () => {
    const F = (id, label, metric, value, cell, sheet) => ({ id, label, metric, period: 'FY2025', value, raw_value: String(value), source: { type: 'file', file_id: 'fq', locator: `'${sheet}'!${cell}` } });
    const a = audit({ facts: [F('F1', 'Reported total costs', 'total_costs', 905, 'B8', 'Income Statement'), F('F2', 'Total assets', 'total_assets', 660, 'B6', 'Balance Sheet'), F('F3', 'Total liabilities and equity', 'total_le', 640, 'B13', 'Balance Sheet')],
      calculations: [{ id: 'C1', description: 'Balance sheet gap', expression: 'F2-F3', claimed_result: 20 }], conclusion: { statement: 'x', depends_on: ['C1', 'F1'] } }, [qs]);
    const costs = a.contradictions.find((x) => x.refs.includes('F1') && x.type === 'source_internal_inconsistency');
    const bs = a.contradictions.find((x) => x.refs.includes('F3') && x.type === 'source_internal_inconsistency');
    assert(costs && !costs.acknowledged_by, 'the total-costs gap of 20 is not explained by the balance-sheet gap of 20');
    assert(bs && bs.acknowledged_by === 'C1', JSON.stringify(bs));
  });

  console.log('Python and Rust agree');
  const clean = await load('fc', fx('clean_statement.xlsx'));
  for (const f of [cases, clean]) {
    await t(`${f.name}: every formula and margin matches exactly`, () => {
      const cc = f.checks.find((c) => c.check === 'cross_check' && c.engine === 'rust');
      assert(cc && cc.ok, cc && cc.message);
      assert(!f.checks.some((c) => c.check === 'engine_disagreement'));
      assert.match(cc.message, /[1-9]\d* formula result\(s\) and transaction sum\(s\) and [1-9]\d* margin\(s\) compared/);
    });
  }
  await t('clean statement: no check fails', () => assert.deepEqual(clean.checks.filter((c) => !c.ok && c.severity !== 'info').map((c) => c.message), []));
  await t('margins: Python = Rust = exact fraction', () => {
    const py = clean.extract.validation.metrics.find((m) => m.metric === 'net_margin' && m.period === 'FY2024');
    assert.equal(py.value, '15.8805'); // 430.4 / 2710.25 × 100 = 15.88045383… → 15.8805
  });
  await t('a disagreement between Python and Rust is reported', () => {
    const f = JSON.parse(JSON.stringify(clean));
    f.extract.validation.metrics[0].value = '99.9999';
    f.extract.validation.formulas[0].recomputed = '1';
    const ch = integrityChecks(f).filter((c) => c.check === 'engine_disagreement');
    assert(ch.some((c) => /margin/.test(c.message)) && ch.some((c) => /formula/.test(c.message)), ch.map((c) => c.message).join(' | '));
  });

  console.log('Report cross-check');
  const xs = table('xs', [['Revenue', 5000000], ['Cost of goods sold', 2300000], ['Net income', 812000]]);
  const ok = audit({ facts: [fact('F1', 'Revenue', 'revenue', 5000000, 'xs', 'B2'), fact('F2', 'Net income', 'net_income', 812000, 'xs', 'B4')], calculations: [{ id: 'C1', description: 'Net margin', expression: 'F2/F1*100', claimed_result: 16.24, unit: '%' }], conclusion: { statement: 'Net margin is 16.24%', type: 'calculation', depends_on: ['C1'] } }, [xs]);
  await t('consistent report: verified, all calculations agree, verdict Supported', () => {
    assert.equal(ok.verdict, 'Supported');
    assert(ok.verification.available && ok.verification.consistent, JSON.stringify(ok.verification));
    assert.equal(ok.verification.agreed, 1);
    assert.equal(ok.calculations[0].crosscheck.exact_value, 16.24);
  });
  await t('an audit error that slipped through is caught and lowers the verdict', () => {
    const a = runAuditUnverified({ analysis: { facts: [fact('F1', 'Revenue', 'revenue', 5000000, 'xs', 'B2'), fact('F2', 'Net income', 'net_income', 812000, 'xs', 'B4')], calculations: [{ id: 'C1', description: 'Net margin', expression: 'F2/F1*100', claimed_result: 16.24 }], claims: [], predictions: [], assumptions: [], conclusion: { statement: 'x', type: 'calculation', depends_on: ['C1'] } }, files: [xs], userTexts: ['q'], replyText: '' });
    a.calculations[0].claimed = 16.9; // simulate a wrong "verified" status in the main audit
    V.crossVerify(a, ['xs']);
    assert.notEqual(a.verdict, 'Supported');
    assert(a.contradictions.some((x) => x.type === 'engine_disagreement' && x.refs.includes('C1')));
    assert.equal(a.stats.contradictions, a.contradictions.length);
    assert.match(a.verification.disagreements[0].reason, /lower|higher/);
  });
  await t('a recommendation resting on a high-impact assumption is not Supported', () => {
    const a = audit({ facts: [fact('F1', 'Revenue', 'revenue', 5000000, 'xs', 'B2'), fact('F2', 'Net income', 'net_income', 812000, 'xs', 'B4')], calculations: [{ id: 'C1', description: 'Net margin', expression: 'F2/F1*100', claimed_result: 16.24 }], assumptions: [{ id: 'A1', text: 'Margins stay the same next year', impact: 'high' }], conclusion: { statement: 'Expand now', type: 'recommendation', depends_on: ['C1'] } }, [xs]);
    assert.equal(a.verdict, 'Partially Supported');
    assert(a.verdict_reasons.some((r) => /recommendation rests on 1 high-impact assumption/.test(r)), a.verdict_reasons.join(' / '));
  });
  await t('findings fall into exactly one category each', () => {
    const a = audit({ ...base, calculations: [{ id: 'C1', description: 'Revenue less opex', expression: 'F1-F2', claimed_result: 6405000 }] }, [f1]);
    assert.deepEqual(a.verification.classification.issues, []);
    assert.equal(a.verification.classification.counts.calculation_error, 1);
    assert.deepEqual(a.verification.count_issues, []);
    assert.deepEqual(a.verification.reference_issues, []);
  });
  await t('edge cases: division by zero, huge and tiny values', () => {
    const z = table('z', [['Revenue', 0], ['Big', 123456789012345], ['Tiny', 0.000001]]);
    const a = audit({ facts: [fact('F1', 'Revenue', 'revenue', 0, 'z', 'B2'), fact('F2', 'Big', 'big', 123456789012345, 'z', 'B3'), fact('F3', 'Tiny', 'tiny', 0.000001, 'z', 'B4')], calculations: [
      { id: 'C1', description: 'Margin', expression: 'F2/F1', claimed_result: 1 },
      { id: 'C2', description: 'Big plus tiny', expression: 'F2+F3', claimed_result: 123456789012345 },
      { id: 'C3', description: 'Tiny times 3', expression: 'F3*3', claimed_result: 0.000003 }], conclusion: { statement: 'x', depends_on: ['C2', 'C3'] } }, [z]);
    const st = Object.fromEntries(a.calculations.map((c) => [c.id, c.status]));
    assert.equal(st.C1, 'cannot_verify');
    assert.equal(st.C2, 'verified');
    assert.equal(st.C3, 'verified');
    assert.equal(a.verification.disagreements.length, 0, JSON.stringify(a.verification.disagreements));
  });
  await t('the Markdown report and the trace include the cross-check', () => {
    const { evidenceSupport, calibrate } = require('../server/confidence');
    const evidence = evidenceSupport(ok);
    const d = { id: 'd1', seq: 1, created_at: '2026-01-01', model: 'test', category: 'profitability', question: 'q', verdict: ok.verdict, analysis: { conclusion: { statement: 'x' } }, audit: ok,
      confidence: { evidence, historical: { n: 0, category: null, sufficient: false, description: 'Not applicable' }, calibration: calibrate(evidence, { n: 0, sufficient: false }, []), self_reported_model_confidence: 'not used' }, trace: { inputs: {}, reply: '' } };
    const md = markdownReport(d);
    assert.match(md, /## Independent cross-check[\s\S]*agreeing with the audit: 1/);
    assert.equal(buildTrace(d).independent_cross_check.agreed, 1);
  });

  console.log('Fallback when a component is missing');
  await t('missing Rust verifier: the audit says it did not run', () => {
    const out = execFileSync(process.execPath, ['-e', `
      process.env.QRS_VERIFIER = '/nonexistent/qrs-verify';
      const { runAudit } = require(${JSON.stringify(path.join(__dirname, '..', 'server', 'audit'))});
      const a = runAudit({ analysis: {}, files: [], userTexts: [], replyText: '' });
      console.log(JSON.stringify(a.verification));`]).toString();
    const v = JSON.parse(out);
    assert.equal(v.available, false);
    assert.match(v.reason, /not built/);
  });
  await t('missing Python: the file check says validation did not run', async () => {
    const out = execFileSync(process.execPath, ['-e', `
      process.env.QRS_PYTHON = '/nonexistent/python';
      const { parseFile } = require(${JSON.stringify(path.join(__dirname, '..', 'server', 'parsers'))});
      parseFile(${JSON.stringify(fx('clean_statement.xlsx'))}, 'clean_statement.xlsx').then((p) => console.log(JSON.stringify(p.validation)));`]).toString();
    const v = JSON.parse(out);
    assert.equal(v.available, false);
    assert.match(v.reason, /could not run/);
  });

  console.log(`\n${pass} checks passed.`);
})();
