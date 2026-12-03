// Deterministic tests of the audit engine using the generated sample files and deliberately faulty analyses.
// Run: node test/audit.test.js
const assert = require('assert');
const path = require('path');
const { parseFile } = require('../server/parsers');
const { integrityChecks } = require('../server/sources');
const { runAudit } = require('../server/audit');
const { evidenceSupport, reliabilityStats, calibrate } = require('../server/confidence');

const dir = path.join(__dirname, '..', 'samples', 'files');
async function load(id, name) {
  const p = await parseFile(path.join(dir, name), name);
  const f = { id, name, kind: p.kind, status: p.status, issues: p.issues || [], extract: { sheets: p.sheets, pages: p.pages, ocr: p.ocr || null, validation: p.validation || null } };
  f.checks = p.status === 'failed' ? [] : integrityChecks(f);
  return f;
}
let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ✔', name); } catch (e) { console.log('  ✖', name, '\n    ', e.message); process.exitCode = 1; } };

(async () => {
  const xl = await load('fx', 'northwind_financials_FY2022-2024.xlsx');
  const pdf = await load('fp', 'northwind_annual_report_FY2024.pdf');
  const scan = await load('fs', 'blank_scan.pdf');
  const bank = await load('fb', 'scanned_bank_statement_Mar2025.pdf');
  const photo = await load('fi', 'bank_statement_photo.png');
  const trades = await load('ft', 'trading_history_2025.csv');
  const exp = await load('fe', 'expenses_Q1_2025.csv');
  const files = [xl, pdf, scan, trades, exp];
  const F = (id, label, metric, period, raw, value, file, locator, extra = {}) => ({ id, label, metric, period, raw_value: raw, value, scale: extra.scale || 1, unit: 'USD', source: { type: 'file', file_id: file, locator, ...extra.src } });

  console.log('File extraction & integrity');
  t('unreadable scanned PDF is reported, not invented', () => { assert.equal(scan.status, 'failed'); assert.match(scan.issues[0], /no recognisable text/); });
  t('hard-coded opex total error is detected in the workbook', () => assert(xl.checks.some((c) => !c.ok && c.ref === "'Income Statement'!D11" && c.recomputed === 2930)));
  t('Qty × Price ≠ Amount trade record is detected', () => assert(trades.checks.some((c) => c.check === 'qty_price_amount' && !c.ok && c.rows.includes(18))));
  t('duplicate and missing expense records are detected', () => { assert(exp.checks.some((c) => c.check === 'duplicates' && !c.ok)); assert(exp.checks.some((c) => c.check === 'missing_values' && !c.ok)); });

  console.log('Scanned documents (Python text recognition)');
  t('scanned PDF without a text layer is read by OCR', () => { assert.equal(bank.status, 'ok'); assert(bank.extract.ocr && bank.extract.ocr.mean_conf > 80); assert(bank.extract.pages[0].lines.some((l) => /Closing balance\s+\|\s+78,779\.50/.test(l))); });
  t('photo of a statement is read by OCR', () => assert(photo.extract.pages[0].lines.some((l) => /126,400\.00/.test(l))));
  t('statement balance identity and running balance pass', () => { assert(bank.checks.some((c) => c.check === 'identity' && c.ok)); assert(bank.checks.some((c) => c.check === 'running_balance' && c.ok)); });
  t('tampered running balance is detected', () => {
    const { integrityChecks: ic } = require('../server/sources');
    const pages = [{ n: 1, lines: bank.extract.pages[0].lines.map((l) => l.replace('104,949.75', '105,949.75')) }];
    const c = ic({ status: 'ok', extract: { pages } });
    assert(c.some((x) => x.check === 'running_balance' && !x.ok));
  });
  t('figure from a scan is verified with OCR caveat', () => {
    const r = runAudit({ analysis: { conclusion: { statement: 'x', depends_on: ['F1'] }, facts: [{ id: 'F1', label: 'Closing balance', metric: 'cash', period: 'Mar 2025', raw_value: '78,779.50', value: 78779.5, scale: 1, source: { type: 'file', file_id: 'fb', locator: 'p.1 L9', row_label: 'Closing balance' } }] }, files: [bank], userTexts: [], replyText: '' });
    assert.equal(r.facts[0].status, 'verified_ocr');
    assert(r.facts[0].ocr_confidence > 80);
  });

  console.log('Audit of a deliberately faulty analysis');
  const bad = {
    conclusion: { statement: 'Revenue grew 12% and net margin is 9.5%', depends_on: ['CL1', 'CL2'] },
    facts: [
      F('F1', 'Revenue FY2023', 'revenue', 'FY2023', '9,310', 9310, 'fx', "'Income Statement'!C3"),
      F('F2', 'Revenue FY2024', 'revenue', 'FY2024', '10,420', 10420, 'fx', "'Income Statement'!D3"), // transcription error (10,240)
      F('F3', 'Net income FY2024', 'net_income', 'FY2024', '786', 786, 'fx', "'Income Statement'!D17"),
      F('F4', 'Net income FY2024', 'net_income', 'FY2024', '812', 812, 'fp', 'p.1 L9', { src: { row_label: 'Net income' } }),
      F('F5', 'EBITDA FY2024', 'ebitda', 'FY2024', '1,999', 1999, 'fp', 'p.2 L3', { src: { row_label: 'EBITDA' } }), // not in document
      { id: 'F6', label: 'Bank balance', metric: 'cash', period: 'FY2024', raw_value: '500', value: 500, scale: 1, unit: 'USD', source: { type: 'file', file_id: 'fs', locator: 'p.1 L1' } },
    ],
    calculations: [
      { id: 'C1', description: 'Revenue growth', expression: '(F2-F1)/F1*100', claimed_result: 11.92, unit: '%' },
      { id: 'C2', description: 'Net margin', expression: 'F3/F2*100', claimed_result: 9.5, unit: '%' }, // arithmetic error
      { id: 'C3', description: 'Margin as ratio', expression: 'F3/F1', claimed_result: 8.44, unit: '' }, // ×100 scaling error
    ],
    claims: [
      { id: 'CL1', text: 'Revenue grew more than 10%', kind: 'fact', supported_by: ['C1'], check: { left: 'C1', op: '>', right: '10' } },
      { id: 'CL2', text: 'Net margin is 9.5%', kind: 'fact', supported_by: ['C2'] },
    ],
    constraints: [{ id: 'K1', description: 'Net margin above 8%', origin: 'user', quote: 'net margin above 8%', check: { left: 'C2', op: '>', right: '8' } }],
    predictions: [{ id: 'P1', target: 'FY2025 revenue', metric: 'revenue', predicted_value: 11500, low: 11000, high: 12000, unit: 'USD', derived_from: 'C1' }],
  };
  const a = runAudit({ analysis: bad, files, userTexts: ['Is net margin above 8%?'], replyText: 'Revenue grew 11.92% to $10,420 and margin is 9.5%. EBITDA was 2,345.' });
  const fact = (id) => a.facts.find((f) => f.id === id), calc = (id) => a.calculations.find((c) => c.id === id);
  t('transcription error: F2 contradicted by source cell (10,240)', () => { assert.equal(fact('F2').status, 'mismatch'); assert.equal(fact('F2').source_value, 10240); });
  t('correct facts verified against cell and PDF line', () => { assert.equal(fact('F1').status, 'verified'); assert.equal(fact('F4').status, 'verified'); assert.equal(fact('F4').provenance.page, 1); });
  t('value absent from document → not found (failed verification, not proven false)', () => { assert.equal(fact('F5').status, 'not_found'); assert(a.uncertainty.unverifiable.includes('F5')); assert(!a.uncertainty.proven_false.includes('F5')); });
  t('fact from unreadable file → unreadable_source', () => assert.equal(fact('F6').status, 'unreadable_source'));
  t('C1 recomputed with source values; attributed to input error', () => { assert.equal(calc('C1').status, 'error'); assert.equal(calc('C1').error.type, 'input_error'); assert(Math.abs(calc('C1').recomputed - 9.989) < 0.01); });
  t('C2 arithmetic error identified', () => { assert.equal(calc('C2').status, 'error'); assert.match(calc('C2').error.type, /arithmetic/); });
  t('C3 percentage/ratio scaling error identified', () => assert.equal(calc('C3').error.type, 'scaling_error'));
  t('cross-source conflict on FY2024 net income detected', () => assert(a.contradictions.some((x) => x.type === 'conflicting_sources' && x.refs.includes('F3') && x.refs.includes('F4'))));
  t('claim CL1 (growth > 10%) contradicted after recomputation', () => assert.equal(a.claims.find((c) => c.id === 'CL1').status, 'contradicted'));
  t('constraint re-evaluated with corrected numbers is violated', () => assert.equal(a.constraints[0].status, 'violated'));
  t('untraced figure (2,345) in the reply is flagged', () => assert(a.untraced.some((u) => u.value === 2345)));
  t('verdict is Contradicted', () => assert.equal(a.verdict, 'Contradicted'));
  t('prediction derived from an erroneous calculation flagged', () => assert(['inconsistent', 'derived_from_error'].includes(a.predictions[0].status)));
  t('evidence support is weak/very weak, not high', () => { const e = evidenceSupport(a); assert(e.estimable); assert(['Weak', 'Very weak'].includes(e.level)); });

  console.log('Audit of a correct analysis');
  const good = {
    conclusion: { statement: 'Revenue grew about 10% in FY2024', depends_on: ['CL1'] },
    facts: [F('F1', 'Revenue FY2023', 'revenue', 'FY2023', '9,310', 9310, 'fx', "'Income Statement'!C3"), F('F2', 'Revenue FY2024', 'revenue', 'FY2024', '10,240', 10240, 'fp', 'p.1 L6', { src: { row_label: 'Revenue' } })],
    calculations: [{ id: 'C1', description: 'Revenue growth', expression: '(F2-F1)/F1*100', claimed_result: 10.0, unit: '%' }],
    claims: [{ id: 'CL1', text: 'Revenue grew about 10%', kind: 'fact', supported_by: ['C1', 'F1', 'F2'] }],
  };
  const g = runAudit({ analysis: good, files: [xl, pdf], userTexts: ['How fast did revenue grow?'], replyText: 'Revenue grew 10.0% from $9,310 to $10,240 (thousands).' });
  t('all verified → Supported', () => assert.equal(g.verdict, 'Supported'));
  t('evidence support Strong', () => assert.equal(evidenceSupport(g).level, 'Strong'));
  t('aggregate over a CSV range with filter recomputed from the file', () => {
    const r = runAudit({ analysis: { conclusion: { statement: 'x', depends_on: ['F1'] }, facts: [{ id: 'F1', label: 'Buy count', metric: 'n', raw_value: 20, value: 20, scale: 1, source: { type: 'file', file_id: 'ft', locator: 'CSV!D2:D31', aggregate: 'count', filter: { column: 'Side', op: '==', value: 'BUY' } } }] }, files: [trades], userTexts: [], replyText: '' });
    assert.equal(r.facts[0].status, 'verified');
  });

  console.log('Historical reliability & calibration');
  const mk = (pe, hit) => ({ decision_id: Math.random() + '', prediction_id: 'P1', category: 'x_forecast', verification: 'user_reported', comparison: { pct_error: pe, hit } });
  const s2 = reliabilityStats([mk(0.02, true), mk(-0.1, false)], 'x_forecast');
  t('fewer than 3 outcomes → insufficient, no calibration', () => { assert.equal(s2.sufficient, false); assert.equal(calibrate({ level: 'Strong' }, s2, []).applied, false); });
  const s4 = reliabilityStats([mk(0.02, true), mk(-0.1, false), mk(-0.12, false), mk(-0.08, false)], 'x_forecast');
  t('poor record lowers calibrated level and widens ranges', () => {
    const c = calibrate({ level: 'Strong' }, s4, [{ id: 'P1', predicted_value: 100, low: 98, high: 102 }]);
    assert.equal(c.calibrated_level, 'Moderate');
    assert(c.calibrated_ranges[0].calibrated_high - c.calibrated_ranges[0].calibrated_low > 4);
  });
  t('posterior hit rate drops as misses accumulate', () => assert(s4.hit_rate_posterior_mean < s2.hit_rate_posterior_mean));
  console.log('Statement structure (generic rules)');
  {
    const os = require('os'), fs = require('fs'), XLSX = require('xlsx');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
    const book = async (id, name, rows) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'S'); XLSX.writeFile(wb, path.join(tmp, name)); const p = await parseFile(path.join(tmp, name), name); const f = { id, name, kind: p.kind, status: p.status, issues: p.issues || [], extract: { sheets: p.sheets, pages: p.pages } }; f.checks = integrityChecks(f); return f; };
    // no blank rows or section headers: revenue, COGS and gross profit sit directly above the expense lines
    const is = await book('a', 'is.xlsx', [['Income statement (EUR millions)', '', ''], ['', '2023', '2024'], ['Net sales', 500, 560], ['Cost of goods sold', 300, 330], ['Gross profit', 200, 230], ['Selling expenses', 40, 45], ['Administrative expenses', 30, 31], ['Research and development', 20, 24], ['Total operating expenses', 90, 105], ['Operating income', 110, 125], ['Interest expense', -8, -9], ['Other income (expense), net', 2, -1], ['Income before tax', 104, 115], ['Income tax', 26, 29], ['Net income', 78, 86], ['Gross margin %', '40.0%', '41.1%'], ['Net margin %', '15.6%', '15.0%']]);
    const tot = (f, ref) => f.checks.find((c) => c.check === 'total_sum' && c.ref === ref);
    t('expense total excludes revenue, COGS and gross profit', () => { const c = tot(is, 'S!B9'); assert(c.ok); assert.deepEqual(c.components.map((x) => x.label), ['Selling expenses', 'Administrative expenses', 'Research and development']); });
    t('wrong total: discrepancy and its direction are stated', () => { const c = tot(is, 'S!C9'); assert(!c.ok); assert.equal(c.recomputed, 100); assert.equal(c.difference, 5); assert.equal(c.direction, 'overstated'); assert.match(c.message, /5 higher/); });
    t('income before tax bridges interest and other items with their signs', () => assert(is.checks.filter((c) => c.check === 'identity' && /Income before tax/.test(c.label)).every((c) => c.ok)));
    // FY2024 operating income 125 = gross profit − the overstated total, so the true figures are 130, 120 and 91
    t('lines built on the overstated total inherit it (understated by 5)', () => { const p = is.checks.filter((c) => c.check === 'propagated_error').map((c) => `${c.ref} ${c.recomputed} ${c.direction}`).sort(); assert.deepEqual(p, ['S!C10 130 understated', 'S!C13 120 understated', 'S!C15 91 understated']); });
    t('stated margin is recomputed from its own statement', () => { const m = is.checks.filter((c) => c.check === 'margin'); assert(m.length >= 4); assert(!m.find((c) => c.ref === 'S!C17').ok); assert(m.find((c) => c.ref === 'S!B16').ok); });
    t('a margin row is never treated as gross profit dollars', () => assert(!is.checks.some((c) => c.check === 'identity' && /Gross profit/.test(c.label) && /B16|C16/.test(c.ref))));
    // nested balance sheet, no blank rows; year-like amounts are data, not headers
    const bs = await book('b', 'bs.xlsx', [['Balance sheet', '', ''], ['', '2023', '2024'], ['Cash', 100, 120], ['Receivables', 50, 60], ['Total current assets', 150, 180], ['Property, plant and equipment', 300, 310], ['Goodwill', 40, 40], ['Total non-current assets', 340, 350], ['Total assets', 490, 530], ['Accounts payable', 60, 70], ['Total current liabilities', 60, 70], ['Long-term debt', 2100, 1900], ['Total liabilities', 2160, 1970], ['Share capital', 100, 100], ['Retained earnings', -1770, -1540], ['Total equity', -1670, -1440], ['Total liabilities and equity', 490, 530]]);
    t('grand totals use their own subtotals, never another section', () => { const c = tot(bs, 'S!B9'); assert(c.ok); assert.deepEqual(c.components.map((x) => x.label), ['Total current assets', 'Total non-current assets']); assert(tot(bs, 'S!B13').ok); assert(tot(bs, 'S!B17').ok); assert(bs.checks.every((x) => x.ok)); });
    // repeated line: the total decides whether it is a copy
    const dup = await book('c', 'dup.xlsx', [['USD thousands', '', ''], ['', 'FY2023', 'FY2024'], ['Revenue', 1000, 1200], ['Cost of revenue', -600, -700], ['Rent', -50, -50], ['Rent', -50, -50], ['Salaries', -200, -220], ['Total costs and expenses', -850, -970], ['Operating income', 150, 230]]);
    t('repeated line not in the total is reported as a duplicate, total still checks', () => { assert(dup.checks.some((c) => c.check === 'duplicate_line' && !c.ok)); assert(tot(dup, 'S!B8').ok); assert(dup.checks.some((c) => /Total costs and expenses/.test(c.label) && c.check === 'identity' && c.ok)); });
    t('identity failing only because of a wrong total is linked to it, not counted twice', () => { const d = xl.checks.find((c) => c.check === 'identity' && c.ref === "'Income Statement'!D13"); assert(!d.ok); assert.equal(d.severity, 'info'); assert.deepEqual(d.derived_from, ["'Income Statement'!D11"]); });
    t('formula-defined totals use the formula range', () => assert.equal(tot(xl, "'Income Statement'!B11").basis, 'formula'));

    console.log('Cross-source and calculation consistency');
    const G = (id, label, metric, period, raw, file, locator, src = {}) => ({ id, label, metric, period, raw_value: raw, value: Number(String(raw).replace(/,/g, '')), scale: 1, unit: 'USD', source: { type: 'file', file_id: file, locator, ...src } });
    // the model only extracts the spreadsheet figure; the PDF disagrees
    const r1 = runAudit({ analysis: { conclusion: { statement: 'Net income was 786', depends_on: ['F1'] }, facts: [G('F1', 'Net income FY2024', 'net_income', 'FY2024', '786', 'fx', "'Income Statement'!D17")] }, files: [xl, pdf], userTexts: [], replyText: '' });
    const cx = r1.contradictions.find((x) => x.type === 'conflicting_sources');
    t('conflict between files is found without the model extracting both values', () => { assert(cx); assert(cx.refs.includes('F1')); assert.match(cx.description, /812/); assert.match(cx.description, /26 higher/); });
    t('a source conflict on the conclusion’s own figure prevents a Supported verdict', () => assert.notEqual(r1.verdict, 'Supported'));
    const r2 = runAudit({ analysis: { conclusion: { statement: 'Revenue was 10,240', depends_on: ['F1'] }, facts: [G('F1', 'Revenue FY2024', 'revenue', 'FY2024', '10,240', 'fx', "'Income Statement'!D3")] }, files: [xl, pdf], userTexts: [], replyText: '' });
    t('a conflict elsewhere is listed but does not change the verdict or the score', () => { assert(r2.contradictions.some((x) => x.type === 'conflicting_sources')); assert.equal(r2.verdict, 'Supported'); assert(!evidenceSupport(r2).penalties.some((p) => /contradiction/.test(p.name))); });
    // a sum that claims to be operating expenses but adds revenue and counts a line twice
    const r3 = runAudit({ analysis: {
      conclusion: { statement: 'FY2024 operating expenses were 13,500', depends_on: ['C1'] },
      facts: [G('F1', 'Revenue FY2024', 'revenue', 'FY2024', '10,240', 'fx', "'Income Statement'!D3"), G('F2', 'Selling and marketing FY2024', 'selling_and_marketing', 'FY2024', '1,390', 'fx', "'Income Statement'!D8"), G('F3', 'General and administrative FY2024', 'g_and_a', 'FY2024', '880', 'fx', "'Income Statement'!D9"), G('F4', 'Research and development FY2024', 'r_and_d', 'FY2024', '660', 'fx', "'Income Statement'!D10"), G('F5', 'G&A FY2024', 'g_and_a', 'FY2024', '880', 'fx', "'Income Statement'!D9")],
      calculations: [{ id: 'C1', description: 'FY2024 total operating expenses', expression: 'F1+F2+F3+F4+F5', claimed_result: 14050 }],
    }, files: [xl], userTexts: [], replyText: '' });
    const c1 = r3.calculations[0];
    t('revenue and a double-counted line in an expense total are definition errors', () => { assert.equal(c1.status, 'error'); assert.equal(c1.error.type, 'definition_error'); assert.equal(c1.recomputed, 2930); assert(c1.definition_issues.some((x) => /F1.*revenue/.test(x))); assert(c1.definition_issues.some((x) => /F5/.test(x))); });
    t('calculation, contradiction list and verdict agree', () => { assert(r3.contradictions.some((x) => x.type === 'definition_error' && x.refs.includes('C1'))); assert.equal(r3.verdict, 'Contradicted'); assert.match(c1.note, /overstated by 11,120/); });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n${pass} checks passed${process.exitCode ? ', some FAILED' : ''}.`);
})();
