// Bridges to the two independent verification components:
//   • finproc.py (Python): validates and normalises spreadsheet and CSV values from the original file.
//   • qrs-verify (Rust):   exact-decimal recomputation, accounting reconciliation and report consistency.
// Both are optional at runtime: if one is missing, the audit says so instead of pretending it ran.
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RUST_BIN = process.env.QRS_VERIFIER || path.join(ROOT, 'verifier', 'target', 'release', 'qrs-verify');
const PYTHON = process.env.QRS_PYTHON || (fs.existsSync(path.join(ROOT, '.venv', 'bin', 'python')) ? path.join(ROOT, '.venv', 'bin', 'python') : 'python3');
const TABLE_EXT = new Set(['.xlsx', '.xlsm', '.csv', '.tsv']);

// ---------- Rust ----------
function rust(cmd, payload) {
  if (!fs.existsSync(RUST_BIN)) return { available: false, reason: 'the Rust verifier is not built (run: cargo build --release in verifier/)' };
  try {
    const out = execFileSync(RUST_BIN, [], { input: JSON.stringify({ cmd, ...payload }), timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
    const r = JSON.parse(out.toString('utf8'));
    if (r.error) return { available: false, reason: r.error };
    return { available: true, ...r };
  } catch (e) {
    return { available: false, reason: `the Rust verifier failed: ${String(e.message).split('\n')[0]}` };
  }
}

// ---------- Python ----------
function python(filePath, originalName) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  if (!TABLE_EXT.has(ext)) return Promise.resolve(null);
  // finproc decides the format from the extension; uploads are stored without one, so pass a named link
  return new Promise((resolve) => {
    let target = filePath, tmp = null;
    if (path.extname(filePath).toLowerCase() !== ext) {
      tmp = path.join(require('os').tmpdir(), `qrs-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
      try { fs.symlinkSync(path.resolve(filePath), tmp); target = tmp; } catch { tmp = null; }
    }
    execFile(PYTHON, [path.join(__dirname, 'finproc.py'), target], { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (tmp) fs.rm(tmp, { force: true }, () => {});
      if (err && !stdout) return resolve({ available: false, reason: `the Python validator could not run: ${String(err.message).split('\n')[0]}` });
      try { resolve(JSON.parse(stdout)); } catch { resolve({ available: false, reason: 'the Python validator returned unreadable output' }); }
    });
  });
}

// ---------- file-level checks ----------
const PY_LABEL = {
  error_value: 'Spreadsheet error values',
  invalid_number: 'Invalid numbers',
  missing_value: 'Missing values in statement rows',
  formula_result_mismatch: 'Saved formula results that do not match their cells',
  sum_includes_subtotal: 'Sums that count a subtotal twice',
  number_as_text: 'Numbers stored as text',
  detail_mismatch: 'Statement lines that do not match their transactions',
  no_detail: 'Statement lines with no supporting transactions',
};

// Python findings, grouped by type and sheet, as integrity checks. Issues already reported by the
// JavaScript checks for the same cell are not repeated.
function pythonChecks(file, existing) {
  const v = file.extract && file.extract.validation;
  if (!v || !v.available) return [];
  const known = new Set(existing.filter((c) => !c.ok && c.ref).map((c) => c.ref));
  const groups = new Map();
  for (const i of v.issues || []) {
    if (i.type === 'formula_result_mismatch' && known.has(i.ref)) continue;
    const k = `${i.type}|${i.sheet}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const out = [];
  for (const list of groups.values()) {
    const i = list[0];
    const sev = list.some((x) => x.severity === 'high') ? 'high' : list.every((x) => x.severity === 'low') ? 'info' : 'medium';
    for (const x of list.length <= 3 ? list : [null]) {
      const one = x || i;
      out.push({
        check: 'value_validation', engine: 'python', type: i.type, ok: false, severity: sev,
        ref: x ? one.ref : `${i.sheet}`, refs: list.map((y) => y.ref),
        message: x ? one.message : `${PY_LABEL[i.type] || i.type} in ${i.sheet}: ${list.length} cell(s) (${list.slice(0, 5).map((y) => y.ref).join(', ')}${list.length > 5 ? '…' : ''}). ${i.message}`,
      });
    }
  }
  // statement lines that agree with the sum of their transactions
  const tied = (v.detail || []).filter((d) => d.ok);
  if (tied.length) out.push({ check: 'detail_reconciliation', engine: 'python', ok: true, refs: tied.map((d) => d.line_ref),
    message: `${tied.length} statement line(s) agree with the sum of their transactions (${tied.slice(0, 6).map((d) => `${d.line_label} = ${d.transactions} "${d.category}" transaction(s)`).join('; ')}${tied.length > 6 ? '…' : ''}).` });
  return out;
}

// Rust: re-add every total, reconcile balance sheets and cash-flow statements, cross-check Python formulas.
function rustStatementChecks(file, existing, blocks) {
  const totals = existing.filter((c) => c.check === 'total_sum' && Array.isArray(c.components) && typeof c.stated === 'number')
    .map((c) => ({ ref: c.ref, label: c.label, stated: c.stated, components: c.components.map((x) => ({ value: x.value, ref: x.ref })), js_ok: c.ok, js_recomputed: c.recomputed }));
  const bl = blocks.map((b, i) => ({
    name: b.sheet || `page ${b.page || i + 1}`,
    rows: b.rows.filter((r) => r.label && r.nums && r.nums.size && !r.isProse).map((r) => ({ label: r.label, cells: [...r.nums].map(([col, n]) => ({ col, value: n.value, ref: n.ref, period: n.period || null })) })),
  }));
  const v = file.extract && file.extract.validation;
  const pyf = v && v.available ? [
    ...(v.formulas || []).map((f) => ({ ref: f.ref, operands: f.operands, recomputed: f.recomputed })),
    // transaction sums by category, re-added independently
    ...(v.detail || []).map((d) => ({ ref: `${d.line_ref} (transactions: ${d.category})`, operands: d.operands, recomputed: d.sum })),
  ] : [];
  if (!totals.length && !bl.some((b) => b.rows.length) && !pyf.length) return { checks: [], summary: null };
  const r = rust('statements', { totals, blocks: bl, python_formulas: pyf });
  if (!r.available) return { checks: [], summary: { available: false, reason: r.reason } };
  const checks = [];
  const covered = new Set(existing.filter((c) => c.check === 'identity').map((c) => c.ref));
  for (const x of r.reconciliations || []) {
    if (covered.has(x.ref)) continue; // the same relationship is already checked (and reported) by the statement rules
    checks.push({ check: x.propagated ? 'propagated_error' : 'identity', engine: 'rust', name: x.rule, ok: x.ok, assumption: x.assumption || undefined, remaining_difference: x.remaining_difference, ref: x.ref, label: x.label, period: x.period, stated: x.stated, recomputed: x.recomputed, difference: x.difference, direction: x.direction,
      components: x.terms.map((t) => ({ label: t.label, value: t.value, ref: t.ref })), severity: x.ok ? undefined : x.severity || 'high', derived_from: x.derived_from, message: x.message });
  }
  for (const t of r.totals || []) {
    if (t.agrees_with_js === false) checks.push({ check: 'engine_disagreement', engine: 'rust', ok: false, severity: 'high', ref: t.ref, message: `Independent exact re-addition disagrees with the total check at ${t.ref}: ${t.message}` });
  }
  for (const p of r.python_formulas || []) {
    if (!p.agree) checks.push({ check: 'engine_disagreement', engine: 'rust+python', ok: false, severity: 'high', ref: p.ref, message: `Python and Rust recompute different results for the formula at ${p.ref} (${p.python_recomputed} vs ${p.rust_recomputed}).` });
  }
  // margins computed by both Python and Rust from the same cells must be identical
  const pyM = new Map((v && v.available ? v.metrics || [] : []).map((m) => [`${m.metric}|${m.numerator_ref}|${m.revenue_ref}`, m.value]));
  let marginPairs = 0;
  for (const m of r.margins || []) {
    const k = `${m.metric}|${m.numerator_ref}|${m.revenue_ref}`;
    if (!pyM.has(k)) continue;
    marginPairs++;
    if (String(pyM.get(k)) !== String(m.value)) checks.push({ check: 'engine_disagreement', engine: 'rust+python', ok: false, severity: 'high', ref: m.numerator_ref, message: `Python and Rust compute different ${m.metric.replace('_', ' ')}s from ${m.numerator_ref} and ${m.revenue_ref} (${pyM.get(k)}% vs ${m.value}%).` });
  }
  return { checks, summary: { available: true, engine: r.engine, version: r.version, ...r.summary, margins_compared: marginPairs } };
}

// ---------- audit-level cross-check ----------
const CALC_FINDING = new Set(['calculation_vs_claim', 'definition_error']);

function auditPayload(a) {
  return {
    facts: a.facts.map((f) => ({ id: f.id, status: f.status, claimed_value: f.claimed_value, audit_value: f.audit_value, provenance: f.provenance ? { cells: f.provenance.cells || [], page: f.provenance.page ?? null, line: f.provenance.line ?? null } : null })),
    calculations: a.calculations.map((c) => ({ id: c.id, expression: c.expression, claimed: c.claimed, recomputed: c.recomputed, arithmetic_result: c.arithmetic_result, status: c.status, error: c.error ? { type: c.error.type } : null })),
    contradictions: a.contradictions.map((x) => ({ id: x.id, type: x.type, severity: x.severity, refs: x.refs, description: x.description, acknowledged_by: x.acknowledged_by || null, duplicate_of: x.duplicate_of || null })),
    errors: (a.errors || []).map((e) => ({ ref: e.ref, type: e.type })),
    missing: a.missing.map((m) => ({ id: m.id, materiality: m.materiality })),
    assumptions: a.assumptions.map((s) => ({ id: s.id, impact: s.impact })),
    claims: a.claims.map((c) => ({ id: c.id, status: c.status })),
    constraints: a.constraints.map((k) => ({ id: k.id })),
    predictions: a.predictions.map((p) => ({ id: p.id })),
    untraced: a.untraced.map((u) => u.raw),
    chain: a.chain, verdict: a.verdict, stats: a.stats,
    conclusion: { type: a.conclusion.type, depends_on: a.conclusion.depends_on, dependency_status: a.conclusion.dependency_status, check: a.conclusion.check },
  };
}

function refreshStats(a) {
  a.stats.contradictions = a.contradictions.length;
  a.stats.calc_errors = a.calculations.filter((c) => c.status === 'error').length;
  a.stats.calcs_verified = a.calculations.filter((c) => ['verified', 'verified_arithmetic', 'computed'].includes(c.status)).length;
}

// Runs after the JavaScript audit. Disagreements become findings, and a verdict the findings do not
// allow is lowered. A second pass confirms that the final report is internally consistent.
function crossVerify(a, knownIds = []) {
  const first = rust('audit', { audit: auditPayload(a), known_ids: knownIds });
  if (!first.available) {
    a.verification = { available: false, reason: first.reason };
    if (a.verdict === 'Supported') a.verdict_reasons.push(`The independent exact-arithmetic cross-check did not run (${first.reason}); the result rests on the main audit only.`);
    return a;
  }
  let nextId = a.contradictions.length + 1;
  for (const d of first.disagreements) {
    const c = a.calculations.find((x) => x.id === d.id);
    if (c) c.crosscheck = { engine: 'rust', status: d.rust_status, agrees: false };
    a.contradictions.push({ id: `X${nextId++}`, type: 'engine_disagreement', severity: 'high', refs: [d.id], description: `Independent exact recomputation disagrees with the audit for ${d.reason}`, origin: 'cross_check', established: false });
  }
  for (const row of first.calculations) {
    const c = a.calculations.find((x) => x.id === row.id);
    if (c && !c.crosscheck) c.crosscheck = { engine: 'rust', status: row.rust_status, agrees: row.agree, exact_value: row.rust_value };
  }
  // calculation errors must appear among the findings
  for (const c of a.calculations.filter((x) => x.status === 'error')) {
    if (!a.contradictions.some((x) => CALC_FINDING.has(x.type) && x.refs.includes(c.id))) a.contradictions.push({ id: `X${nextId++}`, type: c.error && c.error.type === 'definition_error' ? 'definition_error' : 'calculation_vs_claim', severity: 'high', refs: [c.id], description: `${c.id} (${c.description}): ${c.note}` });
  }
  refreshStats(a);
  const vc = first.verdict_check;
  const recheck = first.disagreements.length ? rust('audit', { audit: auditPayload(a), known_ids: knownIds }).verdict_check || vc : vc;
  if (a.verdict === 'Supported' && recheck && !recheck.supported_allowed) {
    a.verdict = 'Partially Supported';
    a.verdict_reasons.push(`Lowered from Supported by the independent cross-check: ${recheck.blocking.join(' ')}`);
  }
  const final = rust('audit', { audit: auditPayload(a), known_ids: knownIds });
  a.verification = final.available ? {
    available: true, engine: final.engine, version: final.version, numeric: final.numeric,
    calculations_checked: final.calculations_checked, agreed: final.agreed, disagreements: first.disagreements,
    reference_issues: final.reference_issues, count_issues: final.count_issues, classification: final.classification,
    verdict_check: final.verdict_check, consistent: final.reference_issues.length === 0 && final.count_issues.length === 0 && final.classification.issues.length === 0 && final.verdict_check.consistent,
  } : { available: false, reason: final.reason };
  return a;
}

module.exports = { rust, python, pythonChecks, rustStatementChecks, crossVerify, RUST_BIN, PYTHON };
