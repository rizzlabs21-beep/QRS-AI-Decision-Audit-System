// Readable, machine-checkable account of one decision, derived only from the stored decision, its audit and
// the source files. Nothing here calls the model; the same inputs always give the same output.
const { fmt } = require('./sources');
const { RULES } = require('./confidence');

const GOOD_CLAIM = new Set(['supported', 'refuted_assertion', 'confirmed_assertion', 'forward_looking']);
const VERIFIED = new Set(['verified', 'verified_ocr', 'verified_weak']);
const STANCES = ['favorable', 'unfavorable', 'defer', 'none'];

// A source document is synthetic demo data when it says so in its first lines.
const DEMO_MARK = /SYNTHETIC DEMO DATA/;
function isDemoFile(f) { return !!(f && f.extract && (f.extract.pages || []).slice(0, 1).some((p) => (p.lines || []).slice(0, 3).some((l) => DEMO_MARK.test(l)))); }

const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DATE_RE = new RegExp(`\\b(\\d{4}-\\d{2}-\\d{2}|(?:${MONTHS})\\.? \\d{1,2},? \\d{4}|\\d{1,2} (?:${MONTHS})\\.? \\d{4})\\b`, 'i');
// The document's own date: a line labelled as a date near the top, else the first date in the first lines.
function documentDate(f) {
  const lines = ((f && f.extract && f.extract.pages) || []).flatMap((p) => p.lines || []).slice(0, 40);
  const labelled = lines.find((l) => /\b(date|dated|issued|prepared|as of|filed|report date)\b/i.test(l) && DATE_RE.test(l));
  const any = labelled || lines.find((l) => DATE_RE.test(l));
  if (!any) return null;
  return { value: any.match(DATE_RE)[1], basis: labelled ? `stated in the document ("${any.trim().slice(0, 80)}")` : 'first date found in the document' };
}

function stanceOf(analysis) {
  const c = (analysis && analysis.conclusion) || {};
  if (STANCES.includes(c.stance)) return { value: c.stance, basis: 'stated by the analysis' };
  if (c.type === 'insufficient_data') return { value: 'defer', basis: 'the analysis concluded the data are insufficient' };
  // decisions recorded before the stance field existed: read the conclusion's own wording
  const t = String(c.statement || '');
  if (/manual review|\bdefer|request (?:more|additional|the missing)|not enough (?:information|evidence)|cannot (?:be )?(?:approved|decided)/i.test(t)) return { value: 'defer', basis: 'inferred from the conclusion wording' };
  if (/\b(?:decline|reject|do not (?:approve|lend|proceed|invest))\b/i.test(t)) return { value: 'unfavorable', basis: 'inferred from the conclusion wording' };
  if (/\b(?:approve|proceed|grant the loan|invest)\b/i.test(t) && !/\b(?:not|don't|do not|before)\b/i.test(t)) return { value: 'favorable', basis: 'inferred from the conclusion wording' };
  return { value: 'none', basis: 'the analysis did not state whether to act' };
}
const STANCE_TEXT = { favorable: 'go ahead (approve)', unfavorable: 'do not proceed (decline)', defer: 'defer to manual review / request more information', none: 'no action recommended' };

function evidenceType(f, file) {
  if (f.source_type === 'user_message') return ['user-entered', 'Stated in the chat. Traced to the user\'s words, but not checked against any document.'];
  if (f.source_type === 'model_knowledge') return ['inferred', 'From the model\'s general knowledge; no document supports it.'];
  if (f.source_type !== 'file') return ['inferred', 'No source was given for this value.'];
  if (file && file.extract && file.extract.ocr) return ['extracted', 'Read from a scanned page by text recognition.'];
  if (file && file.kind === 'table') return ['observed', 'Read directly from the cited cell or range of the file.'];
  return ['extracted', 'Found in the text of the document at the cited page and line.'];
}

function evidenceItems(d, filesById) {
  const a = d.audit;
  const items = a.facts.map((f) => {
    const p = f.provenance || {};
    const file = p.file_id ? filesById[p.file_id] : null;
    const [type, typeNote] = evidenceType(f, file);
    const dd = file ? documentDate(file) : null;
    const location = p.page ? `page ${p.page}, line ${p.line}` : p.locator ? p.locator : p.cells && p.cells.length ? p.cells.join(', ') : null;
    return {
      id: f.id, label: f.label, value: f.claimed_value, value_in_source: f.source_value ?? null, unit: f.unit || '', metric: f.metric || null, period: f.period || null,
      evidence_type: type, evidence_type_note: typeNote,
      source_name: file ? file.name : p.file_name || (f.source_type === 'user_message' ? 'Chat message' : f.source_type === 'model_knowledge' ? 'Model general knowledge' : null),
      source_date: file ? (dd ? { ...dd, uploaded: file.created_at } : { value: null, basis: 'no date in the document', uploaded: file.created_at }) : f.source_type === 'user_message' ? { value: d.created_at, basis: 'time of the chat message' } : null,
      location,
      excerpt: p.text || p.quote || (p.note || null),
      verification: f.status, notes: f.notes || [],
      synthetic_demo: isDemoFile(file),
    };
  });
  for (const c of a.calculations) items.push({ id: c.id, label: c.description, value: c.claimed, value_in_source: c.recomputed ?? null, unit: c.unit || '', metric: c.metric || null, period: c.period || null, evidence_type: 'inferred', evidence_type_note: `Computed by the analysis as ${c.expression}; recomputed independently by the audit.`, source_name: 'Calculation', source_date: null, location: null, excerpt: c.expression, inputs: (c.inputs || []).map((i) => i.id), verification: c.status, notes: c.note ? [c.note] : [] });
  return items;
}

function isRelevant(x, chain) { return x.severity !== 'info' && !x.acknowledged_by && (x.refs.some((r) => chain.has(r)) || x.type === 'claim_vs_evidence'); }

function conflictsView(a, chain) {
  const P = RULES.penalties;
  const contra = Object.fromEntries(a.contradictions.map((x) => [x.id, x]));
  const list = (a.conflicts || []).map((v) => {
    const x = (v.contradiction && contra[v.contradiction]) || (v.status === 'confirmed' ? a.contradictions.find((y) => y.type === 'conflicting_sources' && (v.between || []).every((b) => y.refs.includes(b))) : null) || null;
    let audit;
    if (v.status !== 'confirmed') audit = v.note;
    else if (x && x.duplicate_of) audit = `Same discrepancy as ${x.duplicate_of}; counted once.`;
    else if (x && isRelevant(x, chain)) audit = `Unresolved: the conclusion depends on this evidence, so it counts as a high-severity contradiction (−${P.contradiction_high} evidence points) and prevents a Supported verdict.${x.identified_by ? ` The analysis quantified it in ${x.identified_by}, but which source is right is still open.` : ''}`;
    else audit = 'Listed, but outside the evidence the conclusion depends on, so it does not affect the score or verdict.';
    return { id: v.id, between: v.between, status: v.status, declared_by_analysis: v.declared, description: x ? x.description : v.description_by_analysis || v.note, difference: v.difference ?? null, difference_pct: v.difference_pct ?? null, sources: v.sources || null, handling_by_analysis: v.handling_by_analysis || (v.declared ? '' : 'Not declared by the analysis.'), handling_by_audit: audit };
  });
  // the same pair listed twice (records made before duplicates were merged) is shown once
  for (let i = list.length - 1; i >= 0; i--) { const k = [...(list[i].between || [])].sort().join('|'); if (list.findIndex((v) => [...(v.between || [])].sort().join('|') === k) < i) list.splice(i, 1); }
  // older decisions: conflicts are only in the contradictions list
  if (!a.conflicts) for (const x of a.contradictions.filter((y) => y.type === 'conflicting_sources')) list.push({ id: x.id, between: x.refs.slice(0, 2), status: 'confirmed', declared_by_analysis: false, description: x.description, difference: x.difference ?? null, handling_by_analysis: '', handling_by_audit: isRelevant(x, chain) ? 'Unresolved: counts against the evidence score and prevents a Supported verdict.' : 'Outside the evidence chain; listed only.' });
  return list;
}

function missingView(a, analysis) {
  const P = RULES.penalties;
  const byId = Object.fromEntries((analysis.missing_information || []).map((m) => [m.id, m]));
  const mediumN = a.missing.filter((m) => m.materiality === 'medium').length;
  return a.missing.map((m) => ({
    id: m.id, text: m.text, materiality: m.materiality || 'unrated', flagged_by: m.origin,
    effect_by_analysis: (byId[m.id] && byId[m.id].effect) || m.effect || null,
    effect_on_decision: m.materiality === 'high' ? `−${P.missing_high} evidence points; any high-materiality gap prevents a Supported verdict.`
      : m.materiality === 'medium' ? `−${P.missing_medium} evidence points${mediumN > RULES.caps.missing_medium ? ` (at most ${RULES.caps.missing_medium} medium gaps are counted)` : ''}; does not by itself block a verdict.`
        : 'Noted; no effect on the score or verdict.',
  }));
}

function confidenceView(d) {
  const ev = d.confidence.evidence, cal = d.confidence.calibration, hi = d.confidence.historical;
  const parts = [];
  if (ev.estimable) {
    parts.push(`Evidence support is ${ev.level} (${ev.score}/100). It is a fixed rule-based score: ${Math.round(RULES.weights.fact_verification * 100)}% for how many facts were verified in their sources, ${Math.round(RULES.weights.calculation_verification * 100)}% for calculations the audit reproduced, ${Math.round(RULES.weights.traceability * 100)}% for traceability, minus listed penalties for contradictions, missing information, assumptions and untraced figures.`);
    parts.push(`Here: base ${ev.base}${ev.penalties.length ? `, then ${ev.penalties.map((p) => `${p.name} ${p.points}`).join(', ')}` : ', no penalties'}.`);
  } else parts.push(`Evidence support could not be estimated: ${ev.reason}`);
  parts.push(`It measures how well the evidence supports the conclusion. It is not a probability that the conclusion is correct.`);
  parts.push(cal.applied ? `Past outcomes adjusted it: ${cal.explanation}` : `Past outcomes: ${cal.explanation}`);
  return {
    level: cal.applied ? cal.calibrated_level : ev.level, evidence_level: ev.level, score: ev.score, estimable: ev.estimable,
    how_it_is_produced: parts.join(' '),
    model_self_reported: (d.audit.self_confidence || []).map((x) => x.text),
    model_self_reported_note: 'Any confidence the model states about itself is ignored; it is not a calibrated probability.',
    historical: hi && hi.description,
  };
}

function auditEffect(d, chain) {
  const a = d.audit, st = stanceOf(d.analysis), v = a.verdict;
  const claims = a.claims || [];
  const unsupported = claims.filter((c) => !GOOD_CLAIM.has(c.status)).map((c) => ({ id: c.id, text: c.text, kind: c.kind, status: c.status, reason: (c.reasons || []).join(' ') }));
  const confirmedConflicts = (a.conflicts || a.contradictions.filter((x) => x.type === 'conflicting_sources').map((x) => ({ status: 'confirmed', contradiction: x.id }))).filter((x) => x.status === 'confirmed');
  const highMissing = a.missing.filter((m) => m.materiality === 'high');
  const openConflicts = confirmedConflicts.map((x) => a.contradictions.find((y) => y.id === x.contradiction)).filter((y) => y && isRelevant(y, chain) && !y.duplicate_of);
  const notFound = a.facts.filter((f) => ['not_found', 'mismatch', 'unsourced', 'invalid_locator', 'unreadable_source'].includes(f.status));
  const findings = [];
  for (const f of notFound) findings.push(`${f.id} "${f.label}" ${f.status === 'mismatch' ? `does not match its source (source shows ${fmt(f.source_value)})` : 'could not be found in the cited source'}.`);
  for (const c of a.calculations.filter((x) => x.status === 'error')) findings.push(`${c.id} "${c.description}" is incorrect: stated ${fmt(c.claimed)}, recomputed ${fmt(c.recomputed)}.`);
  for (const c of unsupported) findings.push(`${c.id} (${c.kind}) is ${c.status.replace(/_/g, ' ')}: ${c.reason || c.text}`);
  for (const x of confirmedConflicts) { const k = a.contradictions.find((y) => y.id === x.contradiction); if (k && !k.duplicate_of) findings.push(k.description); }
  for (const m of highMissing) findings.push(`Missing (high materiality): ${m.text}`);
  for (const u of a.untraced || []) findings.push(`The figure "${u.raw}" in the answer is not linked to any evidence.`);
  for (const s of a.self_confidence || []) findings.push(`The answer states its own confidence ("${s.text.slice(0, 90)}"); this is ignored.`);
  let status, final, headline;
  const act = st.value === 'favorable' || st.value === 'unfavorable';
  if (v === 'Supported') { status = 'confirmed'; final = st.value; headline = 'The audit found the conclusion supported by the evidence and left it unchanged.'; }
  else if (v === 'Partially Supported' && act && (openConflicts.length || highMissing.length)) {
    // no automatic approve/decline on conflicting or materially incomplete evidence
    status = 'overridden'; final = 'defer';
    headline = `The audit does not support an automatic decision to ${STANCE_TEXT[st.value]}: ${[openConflicts.length ? `${openConflicts.length} unresolved conflict${openConflicts.length > 1 ? 's' : ''} in the evidence` : '', highMissing.length ? `${highMissing.length} high-materiality gap${highMissing.length > 1 ? 's' : ''}` : ''].filter(Boolean).join(' and ')}. Final status: manual review.`;
  } else if (v === 'Partially Supported') {
    status = act ? 'qualified' : 'confirmed'; final = st.value;
    headline = act ? `The audit qualified the recommendation (${STANCE_TEXT[st.value]}): it stands only subject to the findings below.`
      : st.value === 'defer' ? 'The audit agrees with sending this to manual review: the findings below rule out an automatic decision.' : 'The audit confirmed the conclusion, with the qualifications below.';
  } else {
    if (act) { status = 'overridden'; final = 'defer'; headline = `The audit does not support the recommendation to ${STANCE_TEXT[st.value]}. Final status: manual review — no automatic decision.`; }
    else if (st.value === 'defer') { status = 'confirmed'; final = 'defer'; headline = 'The audit agrees: the evidence does not support an automatic decision. Final status: manual review, pending the missing records.'; }
    else { status = 'qualified'; final = 'defer'; headline = `The evidence does not support the conclusion (${v}); it should not be relied on without review.`; }
  }
  return {
    analysis_stance: st.value, analysis_stance_basis: st.basis, analysis_stance_text: STANCE_TEXT[st.value],
    final_stance: final, final_stance_text: STANCE_TEXT[final], status, headline, verdict: v,
    checked: {
      facts: a.facts.length, facts_verified: a.facts.filter((f) => VERIFIED.has(f.status)).length, facts_user: a.facts.filter((f) => f.status === 'user_provided').length, facts_failed: notFound.length,
      calculations: a.calculations.length, calculations_reproduced: a.calculations.filter((c) => ['verified', 'computed', 'verified_arithmetic'].includes(c.status)).length, calculations_incorrect: a.calculations.filter((c) => c.status === 'error').length,
      claims: claims.length, claims_supported: claims.length - unsupported.length, claims_not_supported: unsupported.length,
      conflicts_confirmed: confirmedConflicts.length, rules: (a.constraints || []).length, rules_violated: (a.constraints || []).filter((k) => k.status === 'violated').length,
    },
    unsupported_claims: unsupported, findings,
  };
}

function limitations(d, items, filesById) {
  const a = d.audit, L = [];
  const userN = items.filter((i) => i.evidence_type === 'user-entered').length;
  const inferredFacts = a.facts.filter((f) => f.source_type === 'model_knowledge').length;
  const userRules = (a.constraints || []).filter((k) => k.origin === 'user');
  if (!userRules.length) L.push((a.constraints || []).length ? 'No policy or threshold was supplied by the user. The rules checked are general rules applied by the analysis, not your institution\'s underwriting or investment policy.' : 'No policy, threshold or underwriting rule was supplied, so no policy constraint could be checked.');
  if (userN) L.push(`${userN} figure(s) come only from the chat. The audit confirms you said them, not that they are true.`);
  if (inferredFacts) L.push(`${inferredFacts} figure(s) come from the model's general knowledge and have no document behind them.`);
  if (a.facts.some((f) => f.status === 'verified_ocr')) L.push('Some figures were read from scans by text recognition and could be misread.');
  const used = new Set(a.facts.map((f) => f.provenance && f.provenance.file_id).filter(Boolean));
  if (!used.size && !userN) L.push('No source document was used.');
  if (!(a.predictions || []).length) L.push('The decision makes no numeric forecast; its accuracy can be checked only by recording the actual outcome of the decision.');
  if ([...used].some((id) => isDemoFile(filesById[id]))) L.push('Synthetic demo data: the sources are fictional and the result says nothing about any real applicant.');
  L.push('QRS output is informational. It is not financial, credit, tax or legal advice, and it does not replace a qualified reviewer.');
  return L;
}

function unresolvedQuestions(a, chain) {
  const Q = [];
  for (const x of a.contradictions.filter((y) => isRelevant(y, chain) && !y.duplicate_of)) Q.push({ ref: x.id, kind: 'contradiction', text: x.description });
  for (const m of a.missing.filter((y) => y.materiality === 'high')) Q.push({ ref: m.id, kind: 'missing_information', text: m.text });
  for (const e of (a.errors || []).filter((y) => !y.established)) Q.push({ ref: e.ref, kind: 'suspected_error', text: e.description });
  return Q;
}

function explainDecision(d, files = []) {
  const filesById = Object.fromEntries(files.map((f) => [f.id, f]));
  const a = d.audit, chain = new Set(a.chain || []);
  const items = evidenceItems(d, filesById);
  const used = new Set(a.facts.map((f) => f.provenance && f.provenance.file_id).filter(Boolean));
  const demo = [...used].some((id) => isDemoFile(filesById[id])) || (d.trace && d.trace.inputs && (d.trace.inputs.files || []).some((f) => /^DEMO_/.test(f.name)));
  const concl = (d.analysis && d.analysis.conclusion) || {};
  return {
    synthetic_demo: !!demo,
    decision: { question: d.question, conclusion: concl.statement || d.conclusion, rationale: concl.rationale || null, category: d.category },
    audit_effect: auditEffect(d, chain),
    evidence_items: items,
    conflicts: conflictsView(a, chain),
    missing_information: missingView(a, d.analysis || {}),
    confidence: confidenceView(d),
    constraints: (a.constraints || []).map((k) => ({ id: k.id, description: k.description, origin: k.origin === 'user' ? 'user policy' : 'general rule applied by the analysis', status: k.status, evaluation: k.evaluation || null })),
    limitations: limitations(d, items, filesById),
    error_attribution: (a.errors || []).filter((e) => e.established).map((e) => ({ ref: e.ref, type: e.type, description: e.description, likely_cause: e.likely_cause })),
    unresolved_questions: unresolvedQuestions(a, chain),
  };
}

module.exports = { explainDecision, stanceOf, isDemoFile, documentDate, STANCE_TEXT };
