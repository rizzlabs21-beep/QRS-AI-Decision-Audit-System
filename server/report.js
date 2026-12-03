// Machine-readable decision trace and readable audit report.
const { fmt } = require('./sources');

function buildTrace(d, outcomes = [], events = []) {
  const a = d.audit;
  return {
    schema: 'fin-decision-trace/1.0',
    decision_id: d.id,
    sequence: d.seq,
    created_at: d.created_at,
    model: d.model,
    category: d.category,
    question: d.question,
    supersedes: d.supersedes || null,
    inputs: d.trace && d.trace.inputs,
    original_conclusion: { statement: d.analysis.conclusion && d.analysis.conclusion.statement, type: d.analysis.conclusion && d.analysis.conclusion.type, depends_on: a.conclusion.depends_on },
    model_reply: d.trace && d.trace.reply,
    evidence: a.facts.map((f) => ({ id: f.id, label: f.label, metric: f.metric, period: f.period, value_claimed: f.claimed_value, value_in_source: f.source_value ?? null, unit: f.unit, scale: f.scale, source_type: f.source_type, provenance: f.provenance || null, verification: f.status, notes: f.notes })),
    claims: a.claims.map((c) => ({ id: c.id, text: c.text, kind: c.kind, supported_by: c.supported_by, contradicted_by: c.contradicted_by, rule_check: c.check || null, audit_status: c.status, reasons: c.reasons })),
    calculations: a.calculations.map((c) => ({ id: c.id, description: c.description, expression: c.expression, inputs: c.inputs, claimed_result: c.claimed, recomputed_result: c.recomputed ?? null, recomputed_with_claimed_inputs: c.recomputed_with_claimed_inputs ?? null, unit: c.unit, verification: c.status, error: c.error || null, note: c.note })),
    assumptions: a.assumptions,
    constraints: a.constraints,
    contradictions: a.contradictions,
    missing_information: a.missing,
    untraced_figures: a.untraced,
    source_integrity_checks: a.integrity,
    predictions: a.predictions,
    uncertainty: a.uncertainty,
    confidence: d.confidence,
    audit: { verdict: a.verdict, reasons: a.verdict_reasons, errors: a.errors, stats: a.stats, method: 'deterministic: source re-reading, independent recomputation, rule evaluation, cross-source comparison' },
    post_decision_records: {
      note: 'Appended after the decision. The original decision and audit above are immutable.',
      outcomes: outcomes.map((o) => ({ id: o.id, prediction_id: o.prediction_id, actual: o.actual, unit: o.unit, verification: o.verification, evidence: o.evidence, comparison: o.comparison, recorded_at: o.created_at })),
      events: events.map((e) => ({ type: e.type, payload: e.payload, at: e.created_at })),
    },
  };
}

const ST = { verified: '✔ verified', verified_weak: '◐ located (weak)', user_provided: '◐ user-stated', mismatch: '✖ contradicted by source', not_found: '? not found in source', unsourced: '? no source', model_knowledge: '? general knowledge', unreadable_source: '? unreadable source', invalid_locator: '? invalid locator', error: '✖ incorrect', verified_arithmetic: '◐ arithmetic ok, inputs unverified', computed: '✔ computed by audit', cannot_verify: '? could not recompute', supported: '✔ supported', partially_supported: '◐ partially supported', undermined: '◐ undermined', contradicted: '✖ contradicted', unverified: '? unverified', forward_looking: '→ forward-looking', assumption: '◇ assumption', satisfied: '✔ satisfied', violated: '✖ violated', cannot_evaluate: '? cannot evaluate' };
const st = (s) => ST[s] || s;
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function markdownReport(d, outcomes = []) {
  const a = d.audit, c = d.confidence;
  const L = [];
  L.push(`# Audit report — Decision D${d.seq}`);
  L.push(`Decision ID: \`${d.id}\` · Created ${d.created_at} · Model: ${d.model} · Category: ${d.category}`);
  L.push('', `**Question:** ${d.question}`, '');
  L.push(`## Verdict: ${a.verdict}`);
  a.verdict_reasons.forEach((r) => L.push(`- ${r}`));
  L.push('', '## Original QRS conclusion', `> ${a.conclusion.statement || '(none)'}`, '');
  L.push('## Confidence assessment');
  L.push(`**Evidence support:** ${c.evidence.level}${c.evidence.score !== null ? ` (${c.evidence.score}/100)` : ''}`);
  if (!c.evidence.estimable) L.push(c.evidence.reason);
  else {
    L.push(`Base ${c.evidence.base} from: ${c.evidence.factors.map((f) => `${f.name} ${f.effect === null ? 'n/a' : f.effect + '%'} (${f.detail})`).join('; ')}.`);
    if (c.evidence.penalties.length) L.push(`Penalties: ${c.evidence.penalties.map((p) => `${p.name} ${p.points}`).join('; ')}.`);
    L.push(`_${c.evidence.note}_`);
  }
  L.push('', `**Historical reliability${c.historical.category ? ` (${c.historical.category.replace(/_/g, ' ')})` : ''}:** ${c.historical.description}`);
  if (c.calibration) L.push(`Calibration: ${c.calibration.explanation}`);
  L.push('', '## Evidence', '| ID | Fact | Value | Source | Verification |', '|---|---|---|---|---|');
  a.facts.forEach((f) => L.push(`| ${f.id} | ${esc(f.label)} | ${fmt(f.claimed_value)}${f.source_value !== undefined && f.status === 'mismatch' ? ` (source: ${fmt(f.source_value)})` : ''} | ${esc(f.provenance ? `${f.provenance.file_name || 'chat'} ${f.provenance.locator_corrected || f.provenance.locator || ''}${f.provenance.page ? ` p.${f.provenance.page} L${f.provenance.line}` : ''}` : f.source_type)} | ${st(f.status)} |`));
  L.push('', '## Independent calculation verification', '| ID | Calculation | Expression | Stated | Recomputed | Result |', '|---|---|---|---|---|---|');
  a.calculations.forEach((x) => L.push(`| ${x.id} | ${esc(x.description)} | \`${esc(x.expression)}\` | ${fmt(x.claimed)} | ${x.recomputed !== undefined ? fmt(x.recomputed) : '—'} | ${st(x.status)} |`));
  L.push('', '## Claims', '| ID | Claim | Kind | Status | Reason |', '|---|---|---|---|---|');
  a.claims.forEach((x) => L.push(`| ${x.id} | ${esc(x.text)} | ${x.kind} | ${st(x.status)} | ${esc(x.reasons.join(' '))} |`));
  if (a.constraints.length) {
    L.push('', '## Constraints');
    a.constraints.forEach((k) => L.push(`- ${k.id} ${k.description} — ${st(k.status)}${k.evaluation && k.evaluation.left !== undefined ? ` (value ${fmt(k.evaluation.left)})` : ''}${k.origin === 'user' ? ` · user-provided${k.origin_verified ? ', quote found in chat' : ', quote not found in chat'}` : ''}`));
  }
  L.push('', '## Contradictions');
  if (!a.contradictions.length) L.push('None detected.');
  a.contradictions.forEach((x) => L.push(`- **${x.id}** [${x.severity}] ${x.description}`));
  L.push('', '## Errors identified');
  if (!a.errors.length) L.push('No errors established.');
  a.errors.forEach((e) => L.push(`- **${e.ref}** (${e.type.replace(/_/g, ' ')}, ${e.established ? 'established' : 'suspected'}): ${e.description} Likely cause: ${e.likely_cause}`));
  L.push('', '## Missing information');
  a.missing.forEach((m) => L.push(`- [${m.materiality}] ${m.text} _(${m.origin})_`));
  L.push('', '## Assumptions');
  a.assumptions.forEach((x) => L.push(`- ${x.id} [${x.impact || 'unrated'}] ${x.text}`));
  L.push('', '## Uncertainty', `- Supported: ${a.uncertainty.supported.join(', ') || '—'}`, `- Uncertain: ${a.uncertainty.uncertain.join(', ') || '—'}`, `- Could not be verified: ${a.uncertainty.unverifiable.join(', ') || '—'}`, `- Proven false: ${a.uncertainty.proven_false.join(', ') || '—'}`);
  L.push('', '_"Could not be verified" means the audit could not confirm the item; it is not evidence that the item is false. "Proven false" items conflict with source data or independent recomputation._');
  if (a.predictions.length) {
    L.push('', '## Predictions', '| ID | Target | Predicted | Range | Derivation check |', '|---|---|---|---|---|');
    a.predictions.forEach((p) => L.push(`| ${p.id} | ${esc(p.target)} | ${fmt(p.predicted_value)} ${p.unit || ''} | ${p.low !== undefined && p.low !== null ? `${fmt(p.low)}–${fmt(p.high)}` : '—'} | ${p.status.replace(/_/g, ' ')} |`));
  }
  if (outcomes.length) {
    L.push('', '## Outcomes (recorded after the decision)');
    outcomes.forEach((o) => {
      L.push(`- ${o.prediction_id}: actual ${fmt(o.actual)} vs predicted ${fmt(o.comparison.predicted)} → error ${fmt(o.comparison.error)} (${o.comparison.pct_error !== null ? (o.comparison.pct_error * 100).toFixed(1) + '%' : 'n/a'}), ${o.comparison.hit ? 'hit' : 'miss'} · ${o.verification.replace(/_/g, ' ')} · ${o.created_at}`);
      (o.comparison.attribution.established || []).forEach((x) => L.push(`  - Established: ${x}`));
      (o.comparison.attribution.possible || []).forEach((x) => L.push(`  - Possible factor: ${x}`));
    });
  }
  return L.join('\n');
}

module.exports = { buildTrace, markdownReport };
