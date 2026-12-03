// Independent, deterministic audit of a model analysis.
// Nothing here asks the AI model anything: every result comes from re-reading the source files,
// recomputing arithmetic, evaluating rules, and comparing values.
const { safeEval, refsOf } = require('./expr');
const { resolveTable, resolveDocument, fmt, normalise } = require('./sources');
const { parseNumber, numbersInText, wordNumbers } = require('./parsers');
const ST = require('./statements');

// "stated 2,830, recomputed 2,930: understated by 100 (3.4%)"
function gapText(stated, recomputed) {
  const d = stated - recomputed;
  if (!d) return '';
  const pct = recomputed ? Math.abs(d / recomputed) * 100 : null;
  return `${d > 0 ? 'overstated' : 'understated'} by ${fmt(Math.abs(d))}${pct !== null ? ` (${pct < 0.1 ? pct.toFixed(2) : pct.toFixed(1)}%)` : ''}`;
}
// Which line-item class a fact is about, from its label or metric name.
function factClass(f) {
  const a = ST.classify(f.label || ''), b = ST.classify(String(f.metric || '').replace(/_/g, ' '));
  return a.cls ? a : b.cls ? b : a;
}
// One rule, used by both the verdict and the evidence score: a contradiction matters for this conclusion
// when it touches an item in the conclusion's evidence chain, or contradicts a claim directly.
function relevantToChain(x, chain) {
  return x.severity !== 'info' && !x.acknowledged_by && (x.refs.some((r) => chain.has(r)) || x.type === 'claim_vs_evidence');
}

const FACT_STRENGTH = { verified: 1, verified_ocr: 0.8, verified_weak: 0.6, user_provided: 0.5, model_knowledge: 0.15, mismatch: 0, not_found: 0, unsourced: 0, unreadable_source: 0, invalid_locator: 0 };

function decimals(n) {
  const s = String(n);
  if (/e/i.test(s)) return 6;
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}
// The largest difference rounding alone can explain for a figure as it was written: half a unit of
// its last decimal (14.24 → 0.005); a whole number counts trailing zeros as rounding but keeps at
// least four significant digits (812,000 → 50; 3,830,000 → 500; 2,830 → 0.5). The Rust verifier
// applies the same rule with exact decimals (verifier/src/decimal.rs, rounding_tolerance).
function precisionTol(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
  const [mant, ex] = Math.abs(n).toString().split(/e/i);
  const [ip, fp = ''] = mant.split('.');
  let digits = (ip + fp).replace(/^0+/, ''), scale = fp.length - Number(ex || 0);
  while (scale > 0 && digits.endsWith('0')) { digits = digits.slice(0, -1); scale--; }
  if (scale > 0) return 0.5 * 10 ** -scale;
  const full = digits + '0'.repeat(-scale);
  const tz = full.length - full.replace(/0+$/, '').length;
  return 0.5 * 10 ** Math.min(tz, Math.max(0, full.length - 4));
}
// A stated result matches when it is within one unit of its own last digit (plus binary floating-point
// noise): half a unit is ordinary rounding, up to one unit is a rounding slip that is noted. There is no
// percentage allowance: 6,405,000 against an exact 6,410,000 is an error, not "close enough".
function tolFor(claimed, recomputed) {
  return 2 * precisionTol(claimed) + 1e-9 * Math.max(1, Math.abs(recomputed));
}
function roundingSlip(claimed, recomputed) {
  const d = Math.abs(claimed - recomputed);
  return d > precisionTol(claimed) + 1e-9 * Math.max(1, Math.abs(recomputed)) && d <= tolFor(claimed, recomputed);
}
function approxEq(a, b, tol) { return Math.abs(a - b) <= tol; }

function asArray(x) { return Array.isArray(x) ? x : []; }

function userTextIncludesNumber(userTexts, value, quote) {
  const all = userTexts.join('\n');
  if (quote && normalise(all).includes(normalise(quote)) && normalise(quote).length >= 3) {
    const nums = [...numbersInText(quote), ...wordNumbers(quote)].map((n) => n.value);
    if (value === undefined || value === null || nums.some((n) => Math.abs(n - value) < 1e-9)) return { ok: true, how: 'quote' };
  }
  if (value === undefined || value === null) return { ok: false };
  for (const t of userTexts) {
    const nums = [...numbersInText(t), ...wordNumbers(t)].map((n) => n.value);
    // also allow "1.2 million" style scales in user text
    const scaled = [];
    const re = /(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|m|mm|million|bn|b|billion)\b/gi;
    let m;
    while ((m = re.exec(t))) {
      const base = parseNumber(m[1]);
      const unit = m[2].toLowerCase();
      const mult = /^k|thousand/.test(unit) ? 1e3 : /^(m|mm|million)$/.test(unit) ? 1e6 : 1e9;
      if (base !== null) scaled.push(base * mult);
    }
    if ([...nums, ...scaled].some((n) => Math.abs(n - value) <= Math.max(1e-9, Math.abs(value) * 1e-9))) return { ok: true, how: 'number' };
  }
  return { ok: false };
}

function labelFromQuote(q) {
  if (!q) return null;
  const nums = numbersInText(q);
  const lab = (nums.length ? q.slice(0, nums[0].index) : q).replace(/[|:]+/g, ' ').trim();
  return lab.length >= 3 ? lab : null;
}

function findValueInTables(file, value, label) {
  const { parseNumber: pn } = require('./parsers');
  const { colLetter } = require('./parsers');
  const lab = normalise(label || '');
  for (const sheet of file.extract.sheets || []) {
    for (let r = 0; r < sheet.nrows; r++) {
      const row = sheet.rows[r];
      const rl = row.find((v) => typeof v === 'string' && v.trim() && pn(v) === null) || '';
      for (let c = 0; c < row.length; c++) {
        const n = pn(row[c]);
        if (n === null || Math.abs(n - value) > Math.max(1e-9, Math.abs(value) * 1e-9)) continue;
        const ref = `${/[^A-Za-z0-9_]/.test(sheet.name) ? `'${sheet.name}'` : sheet.name}!${colLetter(c)}${r + 1}`;
        if (lab && normalise(rl).includes(lab)) return { ref, label: rl };
      }
    }
  }
  return null; // relocation is accepted only when the row label also matches
}

function auditFacts(analysis, filesById, userTexts, findingsByFile) {
  const out = [];
  for (const f of asArray(analysis.facts)) {
    const src = f.source || {};
    const claimedValue = typeof f.value === 'number' ? f.value : parseNumber(f.value);
    const rawClaim = f.raw_value !== undefined && f.raw_value !== null ? f.raw_value : f.value;
    const scale = Number(f.scale) > 0 ? Number(f.scale) : 1;
    const r = { id: f.id, label: f.label, metric: f.metric, period: f.period, unit: f.unit, claimed_value: claimedValue, scale, source_type: src.type || 'unsourced', notes: [] };
    if (claimedValue === null) r.notes.push('The fact has no numeric value.');
    if (src.type === 'file' || src.file_id) {
      const file = filesById[src.file_id];
      r.provenance = { file_id: src.file_id, file_name: file ? file.name : null, locator: src.locator || null, aggregate: src.aggregate || null, filter: src.filter || null, quote: src.quote || null };
      if (!file) { r.status = 'not_found'; r.notes.push(`Cited file ${src.file_id} is not among the uploaded files.`); }
      else if (file.status === 'failed') { r.status = 'unreadable_source'; r.notes.push(`${file.name} could not be read, so this value cannot be checked.`); }
      else if (file.kind === 'table') {
        const res = resolveTable(file, src.locator, src.aggregate, src.filter);
        r.provenance.cells = res.cells; r.provenance.context = res.context; r.provenance.cell_count = res.cellCount;
        if (res.note) r.notes.push(res.note);
        if (!res.ok) {
          r.status = res.reason === 'bad_locator' ? 'invalid_locator' : 'not_found';
          if (res.reason === 'non_numeric' || res.reason === 'empty') r.status = 'not_found';
        } else {
          r.source_raw = res.value;
          const rn0 = parseNumber(rawClaim);
          const expectedRaw = rn0 !== null ? rn0 : (claimedValue !== null ? claimedValue / scale : null);
          const tol = Math.max(1e-9, Math.abs(res.value) * 1e-6, expectedRaw !== null ? 0.5 * 10 ** -decimals(expectedRaw) * (src.aggregate ? 1 : 0) : 0);
          if (expectedRaw !== null && approxEq(res.value, expectedRaw, tol)) r.status = 'verified';
          else {
            r.status = 'mismatch';
            r.notes.push(`Source ${res.cells && res.cells.length === 1 ? res.cells[0] : src.locator} gives ${fmt(res.value)}${src.aggregate ? ` (${src.aggregate})` : ''}; the analysis used ${fmt(expectedRaw)}.`);
            // was the value simply cited at the wrong cell?
            if (!src.aggregate && expectedRaw !== null) {
              const alt = findValueInTables(file, expectedRaw, src.row_label);
              if (alt) {
                r.status = 'verified_weak';
                r.notes.push(`The value ${fmt(expectedRaw)} exists at ${alt.ref}${alt.label ? ` ("${alt.label}")` : ''}; the cited locator ${src.locator} is wrong.`);
                r.provenance.cells = [alt.ref];
                r.provenance.locator_corrected = alt.ref;
                res.value = expectedRaw;
                r.source_raw = expectedRaw;
              }
            }
          }
          r.source_value = res.value * scale;
        }
      } else {
        const res = resolveDocument(file, src.locator, src.row_label || labelFromQuote(src.quote), rawClaim);
        r.provenance.page = res.page; r.provenance.line = res.line; r.provenance.text = res.text;
        if (res.note) r.notes.push(res.note);
        if (res.ok) {
          r.status = res.weak ? 'verified_weak' : 'verified';
          r.source_raw = res.value;
          r.source_value = res.value * scale;
          if (res.pageMatches === false) { r.status = 'verified_weak'; }
          if (file.extract.ocr) {
            const pg = (file.extract.pages || []).find((x) => x.n === res.page);
            const lc = pg && pg.conf ? pg.conf[res.line - 1] : null;
            r.ocr_confidence = lc;
            if (r.status === 'verified') r.status = 'verified_ocr';
            r.notes.push(`Read from a scanned page by text recognition${lc !== null && lc !== undefined ? ` (line confidence ${lc}%)` : ''}; matches the recognised text, but the scan itself could be misread.`);
          }
          if (scale !== 1 && res.scaleHint !== scale) { r.notes.push(`The analysis applied a ×${fmt(scale)} unit scale, but the document ${res.scaleHint === 1 ? 'does not state' : `states ×${fmt(res.scaleHint)}`} on that page.`); r.scale_issue = true; }
        } else if (res.reason === 'mismatch') {
          // Label quoted, different number on that line: try a quoted label search first
          r.status = 'mismatch';
          r.source_candidates = res.sourceNumbers;
          r.provenance.page = res.page; r.provenance.line = res.line;
        } else {
          // label might simply be phrased differently — search the number alone
          const res2 = resolveDocument(file, src.locator, null, rawClaim);
          if (res2.ok) { r.status = 'verified_weak'; r.source_raw = res2.value; r.source_value = res2.value * scale; r.provenance.page = res2.page; r.provenance.line = res2.line; r.provenance.text = res2.text; r.notes = [`Number found at p.${res2.page} line ${res2.line}, but the label "${f.label}" is not on that line.`]; }
          else r.status = 'not_found';
        }
      }
      // scaled value consistency
      const rn = parseNumber(rawClaim);
      if (rn !== null && claimedValue !== null && scale !== 1 && !approxEq(rn * scale, claimedValue, Math.abs(claimedValue) * 1e-6 + 1e-9)) {
        r.notes.push(`Unit conversion error: ${fmt(rn)} × ${fmt(scale)} = ${fmt(rn * scale)}, but the analysis states ${fmt(claimedValue)}.`);
        r.conversion_error = true;
      }
      // source integrity: is the cited cell/line a figure that failed an integrity check?
      const checks = findingsByFile[src.file_id] || [];
      const refs = new Set([...(r.provenance.cells || []), r.provenance.page ? `p.${r.provenance.page} line ${r.provenance.line}` : null].filter(Boolean));
      const bad = checks.filter((c) => !c.ok && c.severity !== 'info' && c.ref && refs.has(c.ref));
      if (bad.length) { r.integrity_issue = bad.map((b) => b.message); r.integrity_difference = bad.find((b) => typeof b.difference === 'number' && b.difference) ? bad.find((b) => typeof b.difference === 'number' && b.difference).difference : undefined; r.notes.push(`Source integrity problem: ${bad.map((b) => b.message).join(' ')}`); }
      const tot = checks.find((c) => c.check === 'total_sum' && c.ref && refs.has(c.ref) && c.components);
      if (tot) r.integrity_components = tot.components.map((x) => x.ref);
    } else if (src.type === 'user_message') {
      const t = userTextIncludesNumber(userTexts, claimedValue, src.quote);
      r.provenance = { quote: src.quote || null };
      if (t.ok) { r.status = 'user_provided'; r.source_value = claimedValue; r.notes.push('Stated by the user in chat; traceable but not independently verified.'); }
      else { r.status = 'not_found'; r.notes.push('Attributed to the user, but this value does not appear in any user message.'); }
    } else if (src.type === 'model_knowledge') {
      r.status = 'model_knowledge';
      r.provenance = { note: src.quote || null };
      r.notes.push('Taken from the model’s general knowledge; no source document supports it. Treated as an assumption.');
    } else {
      r.status = 'unsourced';
      r.notes.push('No source was given for this value.');
    }
    r.strength = FACT_STRENGTH[r.status] ?? 0;
    // value used for independent recomputation: prefer what the source says
    r.audit_value = r.source_value !== undefined ? r.source_value : claimedValue;
    out.push(r);
  }
  return out;
}

function classifyCalcError(claimed, recomputed, recomputedClaimedInputs, inputIssues) {
  if (recomputedClaimedInputs !== null && approxEq(recomputedClaimedInputs, claimed, tolFor(claimed, recomputedClaimedInputs)) && inputIssues.length) {
    return { type: 'input_error', cause: `Arithmetic is correct, but it used input value(s) that differ from the source: ${inputIssues.join('; ')}.` };
  }
  const base = recomputedClaimedInputs ?? recomputed;
  if (base !== 0) {
    if (approxEq(claimed, base * 100, tolFor(claimed, base * 100)) || approxEq(claimed * 100, base, tolFor(claimed * 100, base))) return { type: 'scaling_error', cause: 'The result is off by a factor of 100 (percentage vs. ratio confusion).' };
    for (const k of [1e3, 1e6]) if (approxEq(claimed, base * k, Math.abs(base * k) * 0.002) || approxEq(claimed * k, base, Math.abs(base) * 0.002)) return { type: 'scaling_error', cause: `The result is off by a factor of ${fmt(k)} (unit scale error).` };
    if (approxEq(claimed, -base, tolFor(claimed, base))) return { type: 'sign_error', cause: 'The result has the wrong sign.' };
  }
  if (inputIssues.length) return { type: 'arithmetic_and_input_error', cause: `The arithmetic does not reproduce the stated result, and inputs differ from the source: ${inputIssues.join('; ')}.` };
  return { type: 'arithmetic_error', cause: `The stated result cannot be reproduced from the stated inputs: the expression evaluates to ${fmt(base)}.` };
}

// Does a calculation compute what its description says? For sums that build a named total (e.g. operating
// expenses) every input must be a component of that total: no revenue, no results such as gross profit,
// no ratios, no input counted twice, and no subtotal together with its own detail lines.
function definitionCheck(r, c, factById, results, auditScope) {
  const target = ST.calcTarget(c.description || '');
  const expr = String(c.expression || '').replace(/\s+/g, '');
  const sumRefs = /^[A-Za-z_][\w.]*(\+[A-Za-z_][\w.]*)+$/.test(expr) ? expr.split('+') : /^sum\(([A-Za-z_][\w.]*(,[A-Za-z_][\w.]*)*)\)$/i.test(expr) ? expr.slice(4, -1).split(',') : null;
  if (!sumRefs || !target.cls || target.cls === 'ratio') return;
  const issues = [], drop = new Set();
  const seen = new Map();
  sumRefs.forEach((ref, i) => {
    const f = factById[ref];
    if (seen.has(ref)) { issues.push(`${ref} is added twice`); drop.add(i); return; }
    seen.set(ref, i);
    if (!f) return;
    // the same source cell cited by two different facts
    const cell = f.provenance && (f.provenance.cells && f.provenance.cells.length === 1 ? f.provenance.cells[0] : f.provenance.page ? `p.${f.provenance.page} line ${f.provenance.line}` : null);
    const twin = cell && sumRefs.slice(0, i).map((x) => factById[x]).find((g) => g && g.provenance && (g.provenance.cells || [])[0] === cell && g.audit_value === f.audit_value);
    if (twin) { issues.push(`${ref} and ${twin.id} are the same source figure (${cell}) counted twice`); drop.add(i); return; }
    const k = factClass(f);
    const row = { label: f.label, cls: k.cls, kind: k.kind };
    if (!ST.canBeComponentOf(target.cls === 'total' ? 'total' : target.cls, row, target.label)) {
      issues.push(`${ref} (${f.label}) is ${k.kind === 'ratio' ? 'a ratio' : k.cls === 'revenue' ? 'revenue' : k.kind === 'result' ? `a result line (${String(k.cls).replace(/_/g, ' ')})` : `not part of ${target.label}`}`);
      drop.add(i);
    }
  });
  // a subtotal together with its own components
  const totals = sumRefs.map((ref) => factById[ref]).filter((f) => f && f.integrity_components);
  for (const t of totals) for (const ref of sumRefs) {
    const f = factById[ref];
    if (f && f !== t && f.provenance && (f.provenance.cells || []).some((x) => t.integrity_components.includes(x))) { issues.push(`${ref} is already included in ${t.id} (${t.label})`); drop.add(sumRefs.indexOf(ref)); }
  }
  if (!issues.length) return;
  const kept = sumRefs.filter((_, i) => !drop.has(i));
  const corrected = kept.reduce((s, ref) => s + (factById[ref] ? factById[ref].audit_value : results[ref] ? results[ref].recomputed : 0), 0);
  r.definition_issues = issues;
  if (typeof r.claimed === 'number' && approxEq(r.claimed, corrected, tolFor(r.claimed, corrected))) {
    // the stated figure is right even though the written formula is not
    r.note = `${r.note} The written formula includes items that do not belong in ${target.label} (${issues.join('; ')}), but the stated result equals the sum of the correct components.`;
    return;
  }
  r.arithmetic_result = r.recomputed;
  r.recomputed = corrected;
  auditScope[r.id] = corrected; // later calculations use the corrected value
  r.status = 'error';
  r.difference = typeof r.claimed === 'number' ? r.claimed - corrected : null;
  r.error = { type: 'definition_error', cause: `The formula does not compute ${target.label}: ${issues.join('; ')}.` };
  r.note = `The formula adds items that do not belong in ${target.label} (${issues.join('; ')}). Summing only its components gives ${fmt(corrected)}${typeof r.claimed === 'number' ? `; the stated ${fmt(r.claimed)} is ${gapText(r.claimed, corrected)}` : ''}.`;
}

function auditCalculations(analysis, factAudit) {
  const calcs = asArray(analysis.calculations);
  const auditScope = {}, claimedScope = {}, status = {};
  const factById = Object.fromEntries(factAudit.map((f) => [f.id, f]));
  for (const f of factAudit) {
    if (typeof f.audit_value === 'number') auditScope[f.id] = f.audit_value;
    if (typeof f.claimed_value === 'number') claimedScope[f.id] = f.claimed_value;
  }
  const results = {};
  const pending = new Map(calcs.map((c) => [c.id, c]));
  let guard = 0;
  while (pending.size && guard++ < 50) {
    for (const [id, c] of pending) {
      const refs = refsOf(c.expression);
      const unresolved = refs.filter((r) => pending.has(r) && r !== id);
      if (unresolved.length) continue;
      pending.delete(id);
      const r = { id, description: c.description, expression: c.expression, unit: c.unit, ...(c.metric ? { metric: c.metric, period: c.period || '' } : {}), claimed: typeof c.claimed_result === 'number' ? c.claimed_result : parseNumber(c.claimed_result), inputs: [] };
      const inputIssues = [];
      let unverifiedInputs = 0;
      for (const ref of refs) {
        if (factById[ref]) {
          const fa = factById[ref];
          r.inputs.push({ id: ref, kind: 'fact', value_used: fa.audit_value, claimed: fa.claimed_value, status: fa.status });
          if (fa.status === 'mismatch' && fa.source_value !== undefined) inputIssues.push(`${ref} is ${fmt(fa.source_value)} in the source, not ${fmt(fa.claimed_value)}`);
          if (fa.conversion_error) inputIssues.push(`${ref} has a unit conversion error`);
          if (!['verified', 'verified_ocr', 'verified_weak', 'user_provided'].includes(fa.status)) unverifiedInputs++;
        } else if (results[ref]) {
          const ca = results[ref];
          r.inputs.push({ id: ref, kind: 'calculation', value_used: ca.recomputed, claimed: ca.claimed, status: ca.status });
          if (ca.status === 'error') inputIssues.push(`${ref} is itself incorrect (${fmt(ca.claimed)} vs ${fmt(ca.recomputed)})`);
          if (ca.status !== 'verified') unverifiedInputs++;
        } else {
          r.inputs.push({ id: ref, kind: 'unknown', status: 'missing' });
        }
      }
      const ev = safeEval(c.expression, auditScope);
      const evClaimed = safeEval(c.expression, claimedScope);
      if (!ev.ok) {
        r.status = 'cannot_verify';
        r.note = `Could not recompute: ${ev.error}.`;
      } else {
        r.recomputed = ev.value;
        auditScope[id] = ev.value;
        r.recomputed_with_claimed_inputs = evClaimed.ok ? evClaimed.value : null;
        if (r.claimed === null || r.claimed === undefined) {
          r.status = 'computed';
          r.note = 'No result was stated; the audit computed it.';
        } else if (approxEq(r.claimed, ev.value, tolFor(r.claimed, ev.value))) {
          r.status = unverifiedInputs ? 'verified_arithmetic' : 'verified';
          r.note = unverifiedInputs ? `Arithmetic reproduces the result, but ${unverifiedInputs} input(s) are not verified against a source.` : 'Recomputed independently from source values; matches.';
          if (roundingSlip(r.claimed, ev.value)) { r.rounding_difference = r.claimed - ev.value; r.note += ` The stated ${fmt(r.claimed)} differs from the exact ${ev.value} by one unit in its last digit (a rounding slip, not a calculation error).`; }
        } else {
          r.status = 'error';
          r.difference = r.claimed - ev.value;
          r.error = classifyCalcError(r.claimed, ev.value, r.recomputed_with_claimed_inputs, inputIssues);
          r.note = `Stated ${fmt(r.claimed)}${r.unit ? ' ' + r.unit : ''}, independent recomputation gives ${fmt(ev.value)}${r.unit ? ' ' + r.unit : ''}: the stated result is ${gapText(r.claimed, ev.value)}.`;
        }
      }
      if (ev.ok) definitionCheck(r, c, factById, results, auditScope);
      claimedScope[id] = typeof r.claimed === 'number' ? r.claimed : r.recomputed_with_claimed_inputs;
      results[id] = r;
    }
  }
  for (const [id, c] of pending) results[id] = { id, description: c.description, expression: c.expression, status: 'cannot_verify', note: 'Circular or unresolved references between calculations.', inputs: [] };
  return { list: calcs.map((c) => results[c.id]).filter(Boolean), scope: auditScope };
}

function evalCheck(check, scope) {
  if (!check) return null;
  const left = check.left ?? check.expression;
  const op = check.op || null;
  const l = safeEval(left, scope);
  if (!l.ok) return { ok: null, error: l.error };
  if (!op) return { ok: l.value !== 0, left: l.value };
  const r = safeEval(check.right, scope);
  if (!r.ok) return { ok: null, error: r.error };
  // equality allows only the rounding of the figures compared, unless the rule states its own tolerance
  const stated = check.tolerance_pct !== undefined && check.tolerance_pct !== null && Number(check.tolerance_pct) >= 0;
  const tol = stated ? Math.max(Math.abs(r.value) * Number(check.tolerance_pct) / 100, precisionTol(r.value)) : Math.max(precisionTol(l.value), precisionTol(r.value)) + 1e-9 * Math.max(1, Math.abs(r.value));
  const res = { '<': l.value < r.value, '>': l.value > r.value, '<=': l.value <= r.value + 1e-12, '>=': l.value >= r.value - 1e-12, '==': Math.abs(l.value - r.value) <= tol, '!=': Math.abs(l.value - r.value) > tol }[op];
  if (res === undefined) return { ok: null, error: `Unknown operator ${op}` };
  return { ok: res, left: l.value, right: r.value, op, tolerance: ['==', '!='].includes(op) ? tol : undefined, tolerance_source: ['==', '!='].includes(op) ? (stated ? 'stated in the rule' : 'rounding of the compared figures') : undefined };
}

const GOOD = new Set(['verified', 'verified_ocr', 'verified_weak', 'user_provided', 'computed', 'verified_arithmetic', 'supported', 'satisfied', 'refuted_assertion', 'confirmed_assertion', 'forward_looking', 'consistent']);
const BAD = new Set(['mismatch', 'error', 'contradicted', 'violated', 'inconsistent']);

function runAudit({ analysis, files, userTexts, replyText }) {
  const filesById = Object.fromEntries(files.map((f) => [f.id, f]));
  const findingsByFile = Object.fromEntries(files.map((f) => [f.id, f.checks || []]));
  const facts = auditFacts(analysis, filesById, userTexts, findingsByFile);
  const { list: calcs, scope } = auditCalculations(analysis, facts);
  const factMap = Object.fromEntries(facts.map((f) => [f.id, f]));
  const calcMap = Object.fromEntries(calcs.map((c) => [c.id, c]));
  const contradictions = [];
  const errors = [];
  const missing = asArray(analysis.missing_information).map((m) => ({ ...m, origin: 'model' }));
  let cid = 1;
  const addContra = (o) => { const x = { id: `X${cid++}`, ...o }; contradictions.push(x); return x; };

  // --- fact-level contradictions & errors
  for (const f of facts) {
    if (f.status === 'mismatch') {
      addContra({ type: 'source_vs_analysis', severity: 'high', refs: [f.id], description: `${f.id} (${f.label}): ${f.notes.join(' ')}` });
      errors.push({ ref: f.id, type: 'misread_source', established: true, description: `${f.label} was stated as ${fmt(f.claimed_value)}, but the source shows ${f.source_value !== undefined ? fmt(f.source_value) : (f.source_candidates || []).map(fmt).join(' / ')}.`, likely_cause: 'Transcription or extraction error when reading the source.' });
    }
    if (f.conversion_error) errors.push({ ref: f.id, type: 'unit_conversion', established: true, description: f.notes.find((n) => n.startsWith('Unit conversion')), likely_cause: 'Incorrect application of the document’s unit scale.' });
    if (f.integrity_issue && !contradictions.some((x) => x.type === 'source_internal_inconsistency' && f.integrity_issue.some((m) => x.description.includes(m)))) addContra({ type: 'source_internal_inconsistency', severity: 'high', refs: [f.id], description: `The source figure behind ${f.id} is internally inconsistent: ${f.integrity_issue.join(' ')}`, difference: f.integrity_difference, established: true });
    if (f.status === 'not_found' || f.status === 'unsourced' || f.status === 'invalid_locator') missing.push({ id: `MA-${f.id}`, text: `No verifiable source for ${f.label} (${f.id}).`, materiality: 'medium', origin: 'audit' });
    if (f.status === 'unreadable_source') missing.push({ id: `MA-${f.id}`, text: `${f.label} comes from a file that could not be read.`, materiality: 'high', origin: 'audit' });
  }
  // conflicting facts for the same metric & period from different sources
  const groups = {};
  for (const f of facts) {
    if (!f.metric || f.audit_value === undefined || f.audit_value === null) continue;
    const k = `${normalise(f.metric)}|${normalise(f.period || '')}`;
    (groups[k] = groups[k] || []).push(f);
  }
  for (const g of Object.values(groups)) {
    if (g.length < 2) continue;
    const base = g[0];
    for (const other of g.slice(1)) {
      const a = base.audit_value, b = other.audit_value;
      // the same metric for the same period may differ only by the rounding of the less precise figure
      if (Math.abs(a - b) > Math.max(precisionTol(a), precisionTol(b)) + 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) {
        const where = (f) => (f.provenance ? `${f.provenance.file_name || 'user message'}${f.provenance.locator ? ' ' + f.provenance.locator : ''}` : f.source_type);
        addContra({ type: 'conflicting_sources', severity: 'high', refs: [base.id, other.id], difference: b - a, description: `${String(base.metric).replace(/_/g, ' ')}${base.period ? ' (' + base.period + ')' : ''} differs between sources: ${where(other)} gives ${fmt(b)}, ${fmt(Math.abs(b - a))} ${b > a ? 'higher' : 'lower'} (${fmt(Math.abs((b - a) / (a || 1)) * 100)}%) than ${fmt(a)} from ${where(base)}.` });
      }
    }
  }
  // --- calculations
  for (const c of calcs) {
    if (c.status === 'error') {
      addContra({ type: c.error.type === 'definition_error' ? 'definition_error' : 'calculation_vs_claim', severity: 'high', refs: [c.id], description: `${c.id} (${c.description}): ${c.note}` });
      errors.push({ ref: c.id, type: c.error.type, established: true, description: `${c.description}: ${c.note}`, likely_cause: c.error.cause });
    }
    if (c.status === 'cannot_verify') missing.push({ id: `MA-${c.id}`, text: `${c.id} (${c.description}) could not be recomputed: ${c.note}`, materiality: 'medium', origin: 'audit' });
  }
  // --- constraints
  const constraints = asArray(analysis.constraints).map((k) => {
    const res = evalCheck(k.check || { left: k.left ?? k.expression, op: k.op, right: k.right, tolerance_pct: k.tolerance_pct }, scope);
    let origin_verified = null;
    if (k.origin === 'user') origin_verified = k.quote ? userTextIncludesNumber(userTexts, undefined, k.quote).ok || normalise(userTexts.join(' ')).includes(normalise(k.quote)) : false;
    const r = { id: k.id, description: k.description, origin: k.origin, quote: k.quote, origin_verified, status: res && res.ok === true ? 'satisfied' : res && res.ok === false ? 'violated' : 'cannot_evaluate', evaluation: res };
    if (r.status === 'violated') addContra({ type: 'constraint_violation', severity: 'medium', refs: [k.id], description: `Constraint ${k.id} is violated: ${k.description} (value ${fmt(res.left)} ${res.op || ''} ${res.right !== undefined ? fmt(res.right) : ''} is false).` });
    if (r.status === 'cannot_evaluate') missing.push({ id: `MA-${k.id}`, text: `Constraint "${k.description}" could not be evaluated (${res ? res.error : 'no expression'}).`, materiality: 'medium', origin: 'audit' });
    return r;
  });
  const constraintMap = Object.fromEntries(constraints.map((k) => [k.id, k]));

  // --- claims
  const claimMap = {};
  const claims = asArray(analysis.claims).map((cl) => {
    const r = { id: cl.id, text: cl.text, kind: cl.kind, supported_by: asArray(cl.supported_by), contradicted_by: asArray(cl.contradicted_by), reasons: [] };
    const sup = r.supported_by.map((id) => factMap[id] || calcMap[id] || constraintMap[id] || claimMap[id] ? { id, st: (factMap[id] || calcMap[id] || constraintMap[id] || claimMap[id]).status } : { id, st: 'unknown' });
    const good = sup.filter((s) => GOOD.has(s.st));
    const bad = sup.filter((s) => BAD.has(s.st) || s.st === 'undermined');
    const unknown = sup.filter((s) => s.st === 'unknown');
    if (unknown.length) r.reasons.push(`References not found in the analysis: ${unknown.map((u) => u.id).join(', ')}.`);
    let checkRes = null;
    if (cl.check) {
      checkRes = evalCheck(cl.check, scope);
      r.check = { ...cl.check, result: checkRes };
    }
    const checkInputsGood = cl.check ? refsOf(cl.check.left ?? cl.check.expression).concat(refsOf(cl.check.right || '')).every((id) => !factMap[id] && !calcMap[id] ? true : GOOD.has((factMap[id] || calcMap[id]).status) || (factMap[id] && factMap[id].status === 'mismatch') || (calcMap[id] && calcMap[id].status === 'error')) : false;
    if (cl.kind === 'user_assertion' && checkRes && checkRes.ok !== null) {
      if (checkRes.ok) { r.status = 'confirmed_assertion'; r.reasons.push(`The user's figure agrees with the independently recomputed value (${fmt(checkRes.left)} ${checkRes.op || ''} ${checkRes.right !== undefined ? fmt(checkRes.right) : ''}).`); }
      else if (checkInputsGood) {
        r.status = 'refuted_assertion';
        r.reasons.push(`The user-supplied figure is refuted by recomputation from source data: ${fmt(checkRes.left)} ${checkRes.op || ''} ${checkRes.right !== undefined ? fmt(checkRes.right) : ''} is false.`);
        addContra({ type: 'user_assertion_refuted', severity: 'info', refs: [cl.id], description: `User-supplied assertion refuted: "${cl.text}" (${fmt(checkRes.left)} vs ${checkRes.right !== undefined ? fmt(checkRes.right) : '—'}).` });
        errors.push({ ref: cl.id, type: 'input_assertion_error', established: true, description: `The figure supplied by the user does not match the source-based recomputation (${fmt(checkRes.left)} vs ${checkRes.right !== undefined ? fmt(checkRes.right) : '—'}).`, likely_cause: bad.length ? `It is consistent with erroneous evidence (${bad.map((b) => b.id).join(', ')}).` : 'The supplied figure was derived from different or incorrect inputs.' });
      } else { r.status = 'unverified'; r.reasons.push('The assertion could not be tested against verified inputs.'); }
    } else if (checkRes && checkRes.ok === false) {
      if (checkInputsGood) {
        r.status = 'contradicted';
        r.reasons.push(`Rule check fails with independently recomputed values: ${fmt(checkRes.left)} ${checkRes.op || ''} ${checkRes.right !== undefined ? fmt(checkRes.right) : ''} is false.`);
        errors.push({ ref: cl.id, type: 'unsupported_conclusion', established: true, description: `Claim "${cl.text}" is contradicted by the recomputed figures (${fmt(checkRes.left)} ${checkRes.op || ''} ${checkRes.right !== undefined ? fmt(checkRes.right) : ''} is false).`, likely_cause: bad.length ? `Built on incorrect evidence (${bad.map((b) => b.id).join(', ')}).` : 'Faulty interpretation of the figures.' });
        addContra({ type: 'claim_vs_evidence', severity: 'high', refs: [cl.id], description: `"${cl.text}" — contradicted: ${r.reasons[r.reasons.length - 1]}` });
      } else {
        r.status = 'unverified';
        r.reasons.push('The rule check fails, but its inputs are not verified, so this is a failed verification, not proof the claim is false.');
      }
    } else if (cl.kind === 'prediction' || cl.kind === 'assumption') {
      r.status = cl.kind === 'prediction' ? 'forward_looking' : 'assumption';
      r.reasons.push(cl.kind === 'prediction' ? 'Forward-looking: can only be verified when the outcome is known.' : 'An assumption, not verified by evidence.');
      if (bad.length) r.reasons.push(`Its basis contains errors: ${bad.map((b) => b.id).join(', ')}.`);
    } else if (bad.length) {
      r.status = 'undermined';
      r.reasons.push(`Supporting evidence contains errors (${bad.map((b) => b.id).join(', ')}); the claim is not proven false but is not supported as stated.`);
    } else if (good.length && good.length === sup.length && (!cl.check || (checkRes && checkRes.ok))) {
      r.status = 'supported';
      r.reasons.push(checkRes ? `All evidence verified and the rule check passes (${fmt(checkRes.left)}${checkRes.op ? ` ${checkRes.op} ${fmt(checkRes.right)}` : ''}).` : 'All cited evidence verified.');
    } else if (good.length || (checkRes && checkRes.ok)) {
      r.status = 'partially_supported';
      r.reasons.push(`${good.length} of ${sup.length} supporting item(s) verified.`);
    } else {
      r.status = 'unverified';
      r.reasons.push(sup.length ? 'None of the cited evidence could be verified.' : 'No evidence was cited for this claim.');
    }
    if (r.contradicted_by.length && r.status === 'supported') { r.status = 'partially_supported'; r.reasons.push(`Contradicting evidence acknowledged: ${r.contradicted_by.join(', ')}.`); }
    if (r.status === 'unverified' && cl.kind !== 'interpretation') missing.push({ id: `MA-${cl.id}`, text: `Claim ${cl.id} has no verifiable support.`, materiality: 'medium', origin: 'audit' });
    claimMap[cl.id] = r;
    return r;
  });

  // --- predictions
  const predictions = asArray(analysis.predictions).map((p) => {
    const r = { id: p.id, target: p.target, metric: p.metric, period: p.period, predicted_value: p.predicted_value, low: p.low, high: p.high, unit: p.unit, derived_from: p.derived_from, assumptions: asArray(p.assumptions), baseline_value: p.baseline_value };
    if (p.derived_from && calcMap[p.derived_from]) {
      const c = calcMap[p.derived_from];
      r.recomputed_value = c.recomputed;
      if (typeof c.recomputed === 'number' && typeof p.predicted_value === 'number' && !approxEq(p.predicted_value, c.recomputed, tolFor(p.predicted_value, c.recomputed))) {
        r.status = 'inconsistent';
        r.note = `Prediction ${fmt(p.predicted_value)} does not match its derivation ${p.derived_from} (${fmt(c.recomputed)}).`;
        errors.push({ ref: p.id, type: 'prediction_derivation', established: true, description: r.note, likely_cause: c.status === 'error' ? c.error.cause : 'The predicted value was not carried over correctly from its calculation.' });
      } else r.status = c.status === 'error' ? 'derived_from_error' : 'consistent';
    } else r.status = 'no_derivation';
    if (typeof p.low === 'number' && typeof p.high === 'number' && typeof p.predicted_value === 'number' && !(p.low <= p.predicted_value && p.predicted_value <= p.high)) {
      errors.push({ ref: p.id, type: 'invalid_interval', established: true, description: `Predicted value ${fmt(p.predicted_value)} lies outside its own range ${fmt(p.low)}–${fmt(p.high)}.`, likely_cause: 'Inconsistent forecast specification.' });
    }
    return r;
  });

  // --- figures in the reply/conclusion that are not traced to any fact/calc/prediction/user input
  const traced = [];
  facts.forEach((f) => { [f.claimed_value, f.source_value, f.source_raw, typeof f.claimed_value === 'number' ? f.claimed_value / (f.scale || 1) : null].forEach((v) => typeof v === 'number' && traced.push(v)); });
  calcs.forEach((c) => [c.claimed, c.recomputed].forEach((v) => typeof v === 'number' && traced.push(v)));
  predictions.forEach((p) => [p.predicted_value, p.low, p.high, p.baseline_value].forEach((v) => typeof v === 'number' && traced.push(v)));
  asArray(analysis.constraints).forEach((k) => numbersInText(`${k.description || ''} ${k.right || ''}`).forEach((n) => traced.push(n.value)));
  userTexts.forEach((t) => numbersInText(t).forEach((n) => traced.push(n.value)));
  const exactTraced = [];
  files.forEach((f) => (f.checks || []).forEach((c) => numbersInText(c.message || '').forEach((n) => exactTraced.push(n.value))));
  files.forEach((f) => { if (f.extract && f.extract.ocr && typeof f.extract.ocr.mean_conf === 'number') exactTraced.push(f.extract.ocr.mean_conf, Math.round(f.extract.ocr.mean_conf)); (f.issues || []).forEach((i) => numbersInText(i).forEach((n) => exactTraced.push(n.value))); });
  asArray(analysis.facts).forEach((f) => numbersInText(`${f.label || ''} ${f.period || ''}`).forEach((n) => traced.push(n.value)));
  const isTraced = (v) => exactTraced.some((t) => Math.abs(t - v) < 1e-9) || traced.some((t) => {
    for (const k of [1, 1e3, 1e6, 1e9, 100, 0.01]) {
      const tv = t / k;
      if (Math.abs(tv - v) <= Math.max(0.5 * 10 ** -decimals(v) * 1.0001, Math.abs(tv) * 0.006)) return true;
    }
    return false;
  });
  const untraced = [];
  const textToScan = [replyText || '', analysis.conclusion && analysis.conclusion.statement || '', ...claims.map((c) => c.text || '')].join('\n');
  for (const n of numbersInText(textToScan)) {
    const v = Math.abs(n.value);
    const before = textToScan.slice(Math.max(0, n.index - 8), n.index).toLowerCase();
    if (/(rows?|lines?|page|p\.|l|cell|col(umn)?|note)\s*$/.test(before) || /[a-z_]$/i.test(before)) continue; // part of an id such as file_919b…
    if (v === 0 || (Number.isInteger(v) && v >= 1900 && v <= 2100 && !/[,$]/.test(n.raw)) || (v <= 12 && Number.isInteger(v) && !/[%$.]/.test(n.raw))) continue;
    if (!isTraced(v) && !isTraced(n.value)) {
      const ctx = textToScan.slice(Math.max(0, n.index - 40), n.index + n.raw.length + 30).replace(/\s+/g, ' ');
      if (!untraced.some((u) => u.value === n.value)) untraced.push({ value: n.value, raw: n.raw, context: ctx });
    }
  }
  untraced.forEach((u) => errors.push({ ref: 'reply', type: 'untraced_figure', established: false, description: `The figure "${u.raw}" appears in the answer but is not linked to any extracted fact, calculation or user input ("…${u.context}…").`, likely_cause: 'Possibly computed or recalled without a recorded calculation; cannot be verified.' }));

  // --- integrity findings of files used in the analysis
  const usedFileIds = new Set(facts.map((f) => f.provenance && f.provenance.file_id).filter(Boolean));
  const assumptionsAudit = [];
  const integrity = files.filter((f) => usedFileIds.has(f.id)).flatMap((f) => (f.checks || []).map((c) => ({ ...c, file_id: f.id, file_name: f.name })));
  // facts that read a figure involved in a finding (the cell itself or one of its components)
  const citing = (c) => facts.filter((f) => f.provenance && f.provenance.file_id === c.file_id && [...(f.provenance.cells || []), f.provenance.page ? `p.${f.provenance.page} line ${f.provenance.line}` : null].some((x) => x && (x === c.ref || (c.components || []).some((k) => k.ref === x)))).map((f) => f.id);
  integrity.filter((c) => !c.ok && c.severity !== 'info' && ['total_sum', 'identity', 'margin', 'qty_price_amount', 'running_balance', 'duplicate_line'].includes(c.check)).forEach((c) => {
    const already = contradictions.find((x) => x.type === 'source_internal_inconsistency' && x.description.includes(c.message));
    if (already) { already.refs = [...new Set([...already.refs, ...citing(c)])]; return; }
    addContra({ type: 'source_internal_inconsistency', severity: 'medium', refs: [c.file_id, ...citing(c)], description: `${c.file_name}: ${c.message}`, established: true, difference: c.difference });
  });
  integrity.filter((c) => c.assumption).forEach((c) => assumptionsAudit.push({ id: `AA-${c.file_id}-${c.ref}`, text: `${c.file_name}, ${c.ref}: ${c.assumption}`, impact: 'low', origin: 'audit', used_by: citing(c) }));

  // --- the same line item and period reported differently in two files (independent of what the model extracted)
  const cross = ST.crossSourceConflicts(files);
  for (const x of cross.conflicts) {
    const touching = facts.filter((f) => {
      const p = f.provenance || {};
      const loc = [...(p.cells || []), p.page ? `p.${p.page} line ${p.line}` : null];
      if ((p.file_id === x.a.file_id && loc.includes(x.a.ref)) || (p.file_id === x.b.file_id && loc.includes(x.b.ref))) return true;
      const k = factClass(f);
      return k.cls && `${k.cls}` === x.key && ST.periodIn(`${f.period || ''} ${f.label || ''}`) === x.a.pkey;
    }).map((f) => f.id);
    if (contradictions.some((y) => y.type === 'conflicting_sources' && touching.length && touching.every((t) => y.refs.includes(t)))) continue; // already reported from the extracted facts
    addContra({ type: 'conflicting_sources', origin: 'source_comparison', severity: 'high', refs: [x.a.file_id, x.b.file_id, ...touching], description: x.message, established: true, difference: x.difference });
    if (x.assumption) assumptionsAudit.push({ id: `AA-units-${x.a.file_id}-${x.b.file_id}`, text: x.assumption, impact: 'medium', origin: 'audit', used_by: touching });
  }
  integrity.filter((c) => !c.ok && (c.check === 'missing_values' || c.check === 'duplicates')).forEach((c) => missing.push({ id: `MA-${c.file_id}-${c.check}-${c.ref}`, text: `${c.file_name}: ${c.message}`, materiality: 'medium', origin: 'data check' }));
  files.filter((f) => f.status !== 'ok').forEach((f) => {
    const used = usedFileIds.has(f.id);
    missing.push({ id: `MA-file-${f.id}`, text: `${f.name}: ${f.issues.join(' ')}${used ? '' : ' (not cited in this analysis)'}`, materiality: used ? (f.status === 'failed' ? 'high' : 'medium') : 'low', origin: 'extraction' });
  });

  // --- assumptions
  const assumptions = asArray(analysis.assumptions).map((a) => ({ ...a, origin: a.origin || 'model', used_by: [...claims.filter((c) => c.supported_by.includes(a.id)).map((c) => c.id), ...predictions.filter((p) => p.assumptions.includes(a.id)).map((p) => p.id)] }));
  facts.filter((f) => f.status === 'model_knowledge').forEach((f) => assumptions.push({ id: `AA-${f.id}`, text: `${f.label} = ${fmt(f.claimed_value)} (from general knowledge, unsourced)`, impact: 'medium', origin: 'audit', used_by: [f.id] }));
  assumptions.push(...assumptionsAudit);
  facts.filter((f) => f.scale_issue).forEach((f) => assumptions.push({ id: `AA-scale-${f.id}`, text: `Unit scale ×${fmt(f.scale)} applied to ${f.label} is not stated on the source page.`, impact: 'high', origin: 'audit', used_by: [f.id] }));

  // --- the same gap reported twice (by the model and by the audit) is listed once
  { const seen = new Set(); for (let i = missing.length - 1; i >= 0; i--) { const k = normalise(missing[i].text || ''); if (seen.has(k)) missing.splice(i, 1); else seen.add(k); } }

  // --- conflicts between pieces of evidence. Declared conflicts are recomputed and confirmed or rejected;
  // a converted figure (a calculation with a metric) is also compared with facts for the same metric.
  const conflicts = [];
  {
    const cById = Object.fromEntries(calcs.map((c) => [c.id, c]));
    const fById = Object.fromEntries(facts.map((f) => [f.id, f]));
    const under = (id, seen = new Set()) => { if (seen.has(id)) return seen; seen.add(id); const c = cById[id]; if (c) for (const i of c.inputs || []) under(i.id, seen); return seen; };
    const leafFacts = (id) => [...under(id)].filter((x) => fById[x]);
    const item = (id) => {
      const f = fById[id];
      if (f) return { id, label: f.label, value: f.audit_value ?? f.claimed_value, metric: f.metric, period: f.period, ok: !['mismatch', 'not_found', 'unsourced', 'invalid_locator', 'unreadable_source'].includes(f.status) };
      const c = cById[id];
      if (c) return { id, label: c.description, value: typeof c.recomputed === 'number' ? c.recomputed : null, metric: c.metric, period: c.period, ok: ['verified', 'computed', 'verified_arithmetic'].includes(c.status) };
      return null;
    };
    const srcOf = (id) => [...new Set(leafFacts(id).map((fid) => { const f = fById[fid]; const p = f.provenance || {}; return p.file_name ? `${p.file_name}${p.page ? ` p.${p.page} line ${p.line}` : p.locator ? ` ${p.locator}` : ''}` : f.source_type === 'user_message' ? 'user message' : f.source_type === 'model_knowledge' ? 'general knowledge' : 'no source'; }))];
    const tol = (a, b) => Math.max(precisionTol(a), precisionTol(b)) + 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
    const pctOf = (d, base) => (base ? Math.abs(d / base) * 100 : null);
    const describe = (A, B) => {
      const d = A.value - B.value, p = pctOf(d, B.value);
      return `${A.label} (${fmt(A.value)}, from ${srcOf(A.id).join(', ')}) is ${fmt(Math.abs(d))} ${d > 0 ? 'higher' : 'lower'}${p !== null ? ` (${fmt(+p.toFixed(1))}%)` : ''} than ${B.label} (${fmt(B.value)}, from ${srcOf(B.id).join(', ')}).`;
    };
    const covered = new Set();
    for (const v of asArray(analysis.conflicts)) {
      const ids = asArray(v && v.between).slice(0, 2).map(String);
      const [A, B] = ids.map(item);
      const entry = { id: String(v.id || `V${conflicts.length + 1}`), between: ids, declared: true, description_by_analysis: v.description || '', handling_by_analysis: v.handling || '' };
      if (!A || !B) { conflicts.push({ ...entry, status: 'invalid', note: `The conflict refers to ${ids.filter((x) => !item(x)).join(', ') || 'items'} that do not exist in the analysis.` }); continue; }
      entry.values = [A.value, B.value];
      if (typeof A.value !== 'number' || typeof B.value !== 'number') { conflicts.push({ ...entry, status: 'cannot_evaluate', note: 'One of the values could not be recomputed.' }); continue; }
      const shared = leafFacts(A.id).filter((x) => leafFacts(B.id).includes(x));
      if (shared.length) { conflicts.push({ ...entry, status: 'not_independent', note: `Both sides are built from the same evidence (${shared.join(', ')}), so this is not a conflict between sources.` }); continue; }
      ids.forEach((x) => covered.add(x));
      const d = A.value - B.value;
      entry.difference = d; entry.difference_pct = pctOf(d, B.value);
      if (Math.abs(d) <= tol(A.value, B.value)) { conflicts.push({ ...entry, status: 'not_confirmed', note: `The audit recomputed both values (${fmt(A.value)} and ${fmt(B.value)}); they agree within rounding, so the declared conflict is not confirmed.` }); continue; }
      const x0 = { type: 'conflicting_sources', origin: 'declared_by_analysis', severity: 'high', refs: [A.id, B.id, ...new Set([...leafFacts(A.id), ...leafFacts(B.id)])], difference: d, established: true, description: `Conflicting evidence: ${describe(A, B)}`, handling_by_analysis: entry.handling_by_analysis, conflict_id: entry.id };
      const x = addContra(x0);
      conflicts.push({ ...entry, status: 'confirmed', contradiction: x.id, sources: [srcOf(A.id), srcOf(B.id)], note: 'Confirmed by recomputing both values from the evidence.' });
    }
    // a claim that two figures differ (rule check "!=") which holds is a conflict the analysis asserted
    for (const cl of claims.filter((c) => c.check && c.check.op === '!=' && c.check.result && c.check.result.ok === true)) {
      const L = refsOf(String(cl.check.left ?? '')), R = refsOf(String(cl.check.right ?? ''));
      if (L.length !== 1 || R.length !== 1) continue;
      const [A, B] = [item(L[0]), item(R[0])];
      if (!A || !B || typeof A.value !== 'number' || typeof B.value !== 'number' || (covered.has(A.id) && covered.has(B.id))) continue;
      if (leafFacts(A.id).some((x) => leafFacts(B.id).includes(x))) continue;
      const d = A.value - B.value;
      if (Math.abs(d) <= tol(A.value, B.value)) continue;
      covered.add(A.id); covered.add(B.id);
      const x0 = { type: 'conflicting_sources', origin: 'claim_check', severity: 'high', refs: [A.id, B.id, ...new Set([...leafFacts(A.id), ...leafFacts(B.id)])], difference: d, established: true, description: `Conflicting evidence: ${describe(A, B)}` };
      const x = addContra(x0);
      conflicts.push({ id: `V-${cl.id}`, between: [A.id, B.id], declared: true, status: 'confirmed', values: [A.value, B.value], difference: d, difference_pct: pctOf(d, B.value), contradiction: x.id, sources: [srcOf(A.id), srcOf(B.id)], description_by_analysis: cl.text, handling_by_analysis: '', note: `Asserted by claim ${cl.id} and confirmed by recomputing both values.` });
    }
    // undeclared: a converted figure that disagrees with a fact for the same metric and a compatible period
    const per = (p) => normalise(p || '');
    for (const c of calcs.filter((k) => k.metric && typeof k.recomputed === 'number' && ['verified', 'computed', 'verified_arithmetic'].includes(k.status))) {
      for (const f of facts.filter((y) => y.metric && normalise(y.metric) === normalise(c.metric) && typeof (y.audit_value ?? y.claimed_value) === 'number')) {
        if (covered.has(c.id) && covered.has(f.id)) continue;
        if (per(c.period) && per(f.period) && per(c.period) !== per(f.period)) continue;
        if (leafFacts(c.id).includes(f.id)) continue;
        const A = item(c.id), B = item(f.id), d = A.value - B.value;
        if (Math.abs(d) <= tol(A.value, B.value)) continue;
        covered.add(c.id); covered.add(f.id);
        const x0 = { type: 'conflicting_sources', origin: 'metric_comparison', severity: 'high', refs: [c.id, f.id, ...leafFacts(c.id)], difference: d, established: true, description: `Conflicting evidence (not declared by the analysis): ${describe(A, B)}` };
        const x = addContra(x0);
        conflicts.push({ id: `VA${conflicts.length + 1}`, between: [c.id, f.id], declared: false, status: 'confirmed', values: [A.value, B.value], difference: d, difference_pct: pctOf(d, B.value), contradiction: x.id, sources: [srcOf(c.id), srcOf(f.id)], handling_by_analysis: '', note: 'Found by the audit: same metric, compatible period, different values.' });
      }
    }
    // conflicts found between extracted facts or files are listed too
    for (const x of contradictions.filter((y) => y.type === 'conflicting_sources' && !conflicts.some((v) => v.contradiction === y.id))) conflicts.push({ id: `VS${conflicts.length + 1}`, between: x.refs.slice(0, 2), declared: false, status: 'confirmed', difference: x.difference, contradiction: x.id, handling_by_analysis: '', note: 'Found by the audit when comparing sources.' });
  }

  // --- the answer must not present the model's own certainty as a measured confidence
  const selfConfidence = [];
  {
    const re = /[^.\n]*\b(?:(?:my |our |the )?confidence(?: level)?(?: in [^.\n]{0,40})?\s*(?:is|:|=|of|remains)?\s*(?:very |fairly |quite )?(?:high|moderate|medium|low|strong|weak|\d{1,3}\s?%)|(?:i am|i'm|we are)\s+(?:very |fairly |highly |quite )?(?:confident|certain|sure)|\d{1,3}\s?%\s+(?:confident|certain|sure|likely to be (?:right|correct)))[^.\n]*[.\n]?/gi;
    let m;
    while ((m = re.exec(replyText || ''))) selfConfidence.push({ text: m[0].replace(/\*\*/g, '').trim(), note: 'The answer states the model\'s own confidence. It is not used: confidence in QRS comes only from the audit\'s evidence-support score and recorded outcomes.' });
  }

  // --- findings the analysis itself identified. A source problem that a verified calculation in the analysis
  // quantifies exactly (e.g. "the total is understated by 100,000") is reported, not ignored, by the conclusion:
  // it is listed as identified and confirmed, and is not counted again as an unresolved contradiction.
  // Equal amounts are not enough: the calculation must also be built from the figures the finding is about
  // (two unrelated gaps of 20 are not the same problem).
  const okCalcs = calcs.filter((c) => ['verified', 'computed'].includes(c.status) && typeof c.recomputed === 'number');
  const calcById = Object.fromEntries(calcs.map((c) => [c.id, c]));
  const factsUnder = (id, seen = new Set()) => {
    if (seen.has(id)) return seen; seen.add(id);
    const c = calcById[id];
    if (c) for (const i of c.inputs || []) factsUnder(i.id, seen);
    return seen;
  };
  const exprFacts = (e) => { const out = new Set(); for (const r of refsOf(String(e || ''))) factsUnder(r, out); return out; };
  const overlaps = (set, refs) => refs.some((r) => set.has(r));
  for (const x of contradictions) {
    if (!['source_internal_inconsistency', 'conflicting_sources'].includes(x.type) || typeof x.difference !== 'number' || !x.difference) continue;
    const d = Math.abs(x.difference);
    const c = okCalcs.find((k) => Math.abs(Math.abs(k.recomputed) - d) <= Math.max(0.005, d * 1e-6) && overlaps(factsUnder(k.id), x.refs));
    if (c && x.type === 'conflicting_sources') x.identified_by = c.id; // quantified, but which source is right stays open
    else if (c) x.acknowledged_by = c.id;
  }
  // a rule written by the analysis that restates a finding already listed is the same finding, not a second one
  for (const x of contradictions.filter((y) => y.type === 'constraint_violation')) {
    const k = constraints.find((q) => x.refs.includes(q.id));
    const ev = k && k.evaluation;
    if (!ev || typeof ev.left !== 'number' || typeof ev.right !== 'number') continue;
    const gap = Math.abs(ev.left - ev.right);
    const src = asArray(analysis.constraints).find((q) => q && q.id === k.id) || {};
    const chk = src.check || {};
    const used = new Set([...exprFacts(chk.left ?? chk.expression), ...exprFacts(chk.right), ...exprFacts(src.left ?? src.expression), ...exprFacts(src.right)]);
    const same = contradictions.find((y) => y !== x && y.type !== 'constraint_violation' && typeof y.difference === 'number' && Math.abs(Math.abs(y.difference) - gap) <= Math.max(0.005, gap * 1e-6) && overlaps(used, y.refs));
    if (same) { x.severity = 'info'; x.duplicate_of = same.id; x.description += ` This is the same discrepancy as ${same.id}.`; }
  }

  // --- conclusion & verdict
  const concl = analysis.conclusion || {};
  const deps = asArray(concl.depends_on);
  const predMap = Object.fromEntries(predictions.map((p) => [p.id, { status: p.status === 'inconsistent' ? 'error' : p.status === 'derived_from_error' ? 'undermined' : 'forward_looking' }]));
  const depStatus = deps.map((id) => ({ id, st: (claimMap[id] || calcMap[id] || factMap[id] || constraintMap[id] || predMap[id] || { status: 'unknown' }).status }));
  // transitive evidence chain
  const chain = new Set();
  const visit = (id) => {
    if (chain.has(id)) return;
    chain.add(id);
    if (claimMap[id]) claimMap[id].supported_by.forEach(visit);
    if (calcMap[id]) (calcMap[id].inputs || []).forEach((i) => visit(i.id));
    const pr = predictions.find((p) => p.id === id);
    if (pr) { if (pr.derived_from) visit(pr.derived_from); pr.assumptions.forEach(visit); }
  };
  deps.forEach(visit);
  if (!deps.length) [...facts, ...calcs, ...claims].forEach((x) => chain.add(x.id));
  const chainFacts = facts.filter((f) => chain.has(f.id));
  const chainCalcs = calcs.filter((c) => chain.has(c.id));
  const verifiedFacts = chainFacts.filter((f) => ['verified', 'verified_ocr', 'verified_weak'].includes(f.status));
  const userFacts = chainFacts.filter((f) => f.status === 'user_provided');
  const relevantContra = contradictions.filter((x) => relevantToChain(x, chain));
  const highMissing = missing.filter((m) => m.materiality === 'high');

  const reasons = [];
  let verdict;
  const acknowledged = contradictions.filter((x) => x.acknowledged_by && x.refs.some((r) => chain.has(r) || calcMap[x.acknowledged_by]));
  const contradictedDeps = depStatus.filter((d) => d.st === 'contradicted' || d.st === 'violated' || d.st === 'error' || d.st === 'mismatch');
  let conclusionCheck = null;
  if (concl.check) conclusionCheck = evalCheck(concl.check, scope);
  if (contradictedDeps.length || (conclusionCheck && conclusionCheck.ok === false)) {
    verdict = 'Contradicted';
    if (contradictedDeps.length) reasons.push(`The conclusion depends on ${contradictedDeps.map((d) => `${d.id} (${d.st})`).join(', ')}, which the evidence shows to be incorrect.`);
    if (conclusionCheck && conclusionCheck.ok === false) reasons.push(`The conclusion's own rule check fails with recomputed values (${fmt(conclusionCheck.left)} ${conclusionCheck.op || ''} ${conclusionCheck.right !== undefined ? fmt(conclusionCheck.right) : ''}).`);
  } else if (verifiedFacts.length + userFacts.length === 0 || (chainFacts.length === 0 && chainCalcs.length === 0)) {
    verdict = 'Insufficient Evidence';
    reasons.push(chainFacts.length ? `None of the ${chainFacts.length} fact(s) behind the conclusion could be verified against a source or traced to user input.` : 'The conclusion is not linked to any extracted evidence.');
  } else {
    const issues = [];
    const depBad = depStatus.filter((d) => !GOOD.has(d.st) && d.st !== 'forward_looking');
    if (depBad.length) issues.push(`${depBad.length} of ${deps.length} conclusion dependencies are not fully supported (${depBad.map((d) => `${d.id}: ${d.st.replace(/_/g, ' ')}`).join(', ')}).`);
    if (relevantContra.length) issues.push(`${relevantContra.length} unresolved contradiction(s) in the evidence.`);
    const unv = chainFacts.length - verifiedFacts.length - userFacts.length;
    if (unv) issues.push(`${unv} of ${chainFacts.length} input fact(s) could not be verified.`);
    if (highMissing.length) issues.push(`${highMissing.length} high-materiality information gap(s).`);
    if (untraced.length) issues.push(`${untraced.length} figure(s) in the answer are untraced.`);
    if (chainCalcs.some((c) => c.status === 'cannot_verify')) issues.push('Some calculations could not be recomputed.');
    const fwd = depStatus.some((d) => d.st === 'forward_looking');
    if (!issues.length) {
      verdict = 'Supported';
      reasons.push(`All ${chainFacts.length} input fact(s) trace to sources or user input${chainCalcs.length ? `, all ${chainCalcs.length} calculation(s) were reproduced independently` : ''}, and no contradictions affect the evidence behind the conclusion.`);
      const other = contradictions.filter((x) => x.severity !== 'info' && !relevantContra.includes(x));
      if (other.length) reasons.push(`${other.length} data inconsistenc${other.length > 1 ? 'ies were' : 'y was'} found in the sources (listed under Contradictions), outside the evidence chain behind the conclusion.`);
      if (userFacts.length) reasons.push(`${userFacts.length} input(s) are user-stated and were not independently verified.`);
      if (fwd) reasons.push('Forward-looking elements rest on the listed assumptions and remain unverified until outcomes are known.');
    } else {
      verdict = 'Partially Supported';
      reasons.push(...issues);
    }
    if (verdict === 'Partially Supported' && verifiedFacts.length === 0 && userFacts.length && highMissing.length) {
      verdict = 'Insufficient Evidence';
      reasons.unshift('Only user-stated figures are available and material information is missing.');
    }
  }

  // uncertainty classes
  const uncertainty = { supported: [], uncertain: [], unverifiable: [], proven_false: [] };
  for (const f of facts) (f.status === 'verified' ? uncertainty.supported : f.status === 'mismatch' ? uncertainty.proven_false : ['verified_ocr', 'verified_weak', 'user_provided'].includes(f.status) ? uncertainty.uncertain : uncertainty.unverifiable).push(f.id);
  for (const c of calcs) (c.status === 'verified' || c.status === 'computed' ? uncertainty.supported : c.status === 'error' ? uncertainty.proven_false : c.status === 'verified_arithmetic' ? uncertainty.uncertain : uncertainty.unverifiable).push(c.id);
  for (const c of claims) (c.status === 'supported' ? uncertainty.supported : c.status === 'contradicted' ? uncertainty.proven_false : ['partially_supported', 'undermined', 'forward_looking'].includes(c.status) ? uncertainty.uncertain : uncertainty.unverifiable).push(c.id);

  return {
    facts, calculations: calcs, claims, constraints, predictions, assumptions, contradictions, missing, untraced, integrity, errors, conflicts, self_confidence: selfConfidence,
    uncertainty, conclusion: { statement: concl.statement, type: concl.type, depends_on: deps, dependency_status: depStatus, check: concl.check ? { ...concl.check, result: conclusionCheck } : null },
    chain: [...chain], verdict, verdict_reasons: acknowledged.length ? [...reasons, `${acknowledged.length} problem(s) in the sources were identified by the analysis and confirmed independently by the audit (${acknowledged.map((x) => `${x.id} via ${x.acknowledged_by}`).join(', ')}).`] : reasons,
    stats: { facts: facts.length, chain_facts: chainFacts.length, verified_facts: verifiedFacts.length, user_facts: userFacts.length, calcs: calcs.length, chain_calcs: chainCalcs.length, calc_errors: calcs.filter((c) => c.status === 'error').length, calcs_verified: calcs.filter((c) => ['verified', 'verified_arithmetic', 'computed'].includes(c.status)).length, contradictions: contradictions.length, relevant_contradictions: relevantContra.length, high_missing: highMissing.length, medium_missing: missing.filter((m) => m.materiality === 'medium').length },
  };
}

// The exported audit: the main audit above, then the independent Rust cross-check (verify.js).
function runAuditVerified(args) {
  const a = runAudit(args);
  return require('./verify').crossVerify(a, (args.files || []).map((f) => f.id));
}

module.exports = { runAudit: runAuditVerified, runAuditUnverified: runAudit, evalCheck, FACT_STRENGTH, relevantToChain, precisionTol, tolFor };
