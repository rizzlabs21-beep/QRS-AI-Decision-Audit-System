// Outcome feedback for decisions (approve / decline / review), as opposed to numeric forecasts (outcomes.js).
// Deterministic: it compares the recorded recommendation with what actually happened, labels the error,
// lists the audit flags that existed before the outcome, and updates a track record that later decisions use.
const { stanceOf, STANCE_TEXT } = require('./explain');
const { RULES } = require('./confidence');

const ACTUALS = { favorable: 'went well (e.g. loan repaid, investment performed as hoped)', unfavorable: 'went badly (e.g. default, loss, the risk materialised)' };
const LABELS = {
  true_positive: 'Correct: recommended going ahead, and the outcome was favorable.',
  true_negative: 'Correct: recommended declining, and the outcome was unfavorable.',
  false_positive: 'False positive: recommended going ahead, but the outcome was unfavorable.',
  false_negative: 'False negative: recommended declining, but the outcome was favorable.',
  unsupported_conclusion: 'Unsupported conclusion: the analysis made an approve/decline call the audit had not found fully supported, and the outcome went against it.',
  deferred: 'Deferred: no automatic decision was made, so there is no approve/decline call to score.',
  not_applicable: 'No action was recommended, so the outcome cannot be scored.',
};

// Which audit flags existed at decision time (they are candidate explanations, not proven causes).
function flagsAtDecision(d) {
  const a = d.audit, chain = new Set(a.chain || []);
  const F = [];
  for (const x of a.contradictions.filter((y) => y.severity !== 'info' && !y.acknowledged_by && !y.duplicate_of && y.refs.some((r) => chain.has(r)))) F.push({ ref: x.id, kind: 'contradiction', text: x.description });
  for (const m of a.missing.filter((y) => y.materiality === 'high')) F.push({ ref: m.id, kind: 'missing_information', text: m.text });
  for (const s of a.assumptions.filter((y) => y.impact === 'high')) F.push({ ref: s.id, kind: 'assumption', text: s.text });
  for (const c of (a.claims || []).filter((y) => ['unverified', 'contradicted', 'undermined', 'partially_supported'].includes(y.status))) F.push({ ref: c.id, kind: 'unsupported_claim', text: `${c.text} (${c.status.replace(/_/g, ' ')})` });
  for (const f of a.facts.filter((y) => ['not_found', 'mismatch', 'unsourced'].includes(y.status))) F.push({ ref: f.id, kind: 'unverified_fact', text: `${f.label} (${f.status.replace(/_/g, ' ')})` });
  return F;
}

function compareDecision(d, actual) {
  const st = stanceOf(d.analysis).value;
  const supported = d.audit.verdict === 'Supported';
  let call = null;
  if (st === 'favorable') call = actual === 'favorable' ? 'true_positive' : 'false_positive';
  else if (st === 'unfavorable') call = actual === 'unfavorable' ? 'true_negative' : 'false_negative';
  const wrong = call === 'false_positive' || call === 'false_negative';
  const error_type = !call ? (st === 'defer' ? 'deferred' : 'not_applicable') : wrong && !supported ? 'unsupported_conclusion' : wrong ? call : 'correct';
  const flags = flagsAtDecision(d);
  let audit_assessment;
  if (!call) audit_assessment = st === 'defer' ? `The decision was sent to manual review${d.audit.verdict !== 'Supported' ? ` and the audit agreed no automatic decision was supported (verdict ${d.audit.verdict})` : ''}. The outcome is recorded in the track record but not scored as right or wrong.` : 'Nothing to assess.';
  else if (wrong && !supported) audit_assessment = `The audit had flagged this decision before the outcome (verdict ${d.audit.verdict}); acting on the analysis despite those flags is the likely source of the error.`;
  else if (wrong) audit_assessment = 'The audit had found the decision Supported and did not flag this error: a miss by the audit.';
  else if (!supported) audit_assessment = `The outcome matched the recommendation even though the audit had not found it fully supported (verdict ${d.audit.verdict}); the audit was more cautious than this outcome needed.`;
  else audit_assessment = 'The audit found the decision supported, and the outcome agreed.';
  const attribution = wrong ? (flags.length ? flags : [{ ref: null, kind: 'none', text: 'No audit flag preceded this error. Its cause is not in the recorded evidence.' }]) : !call ? flags : [];
  return {
    analysis_stance: st, analysis_stance_text: STANCE_TEXT[st], audit_verdict: d.audit.verdict, actual, actual_text: ACTUALS[actual],
    call, error_type, label: LABELS[error_type === 'correct' ? call : error_type], audit_assessment,
    attribution, attribution_note: wrong ? 'These flags existed in the audit record before the outcome was known. They are candidate explanations, not proven causes.' : !call && flags.length ? `Flags the audit raised before the outcome. No recommendation error is attributed because no automatic decision was made${actual === 'unfavorable' ? '; the outcome is consistent with the caution these flags called for' : ''}.` : null,
  };
}

// Track record: latest record per decision. Accuracy uses a Beta(1,1) prior like forecast reliability.
function trackRecord(records, category = null) {
  const latest = new Map();
  for (const r of records) latest.set(r.decision_id, r);
  let rows = [...latest.values()];
  if (category) rows = rows.filter((r) => r.category === category);
  const by = (t) => rows.filter((r) => r.comparison.error_type === t).length;
  const decided = rows.filter((r) => r.comparison.call);
  const correct = decided.filter((r) => r.comparison.error_type === 'correct').length;
  const wrong = decided.length - correct;
  const flaggedWrong = decided.filter((r) => r.comparison.error_type !== 'correct' && r.comparison.audit_verdict !== 'Supported').length;
  const a = correct + 1, b = wrong + 1;
  return {
    category: category || 'all', outcomes: rows.length, decided: decided.length, correct,
    false_positive: by('false_positive'), false_negative: by('false_negative'), unsupported_conclusion: by('unsupported_conclusion'), deferred: by('deferred'),
    accuracy_observed: decided.length ? correct / decided.length : null,
    accuracy_posterior_mean: a / (a + b),
    errors_flagged_by_audit: wrong ? `${flaggedWrong} of ${wrong}` : null,
    sufficient: decided.length >= RULES.min_history,
    min_history: RULES.min_history,
  };
}

function describeTrack(t) {
  if (!t.outcomes) return `No decision outcomes recorded${t.category !== 'all' ? ` for ${t.category.replace(/_/g, ' ')}` : ''} yet.`;
  const parts = [`${t.outcomes} outcome(s) recorded${t.category !== 'all' ? ` for ${t.category.replace(/_/g, ' ')}` : ''}: ${t.correct} correct, ${t.false_positive} false positive, ${t.false_negative} false negative, ${t.unsupported_conclusion} unsupported conclusion, ${t.deferred} deferred.`];
  if (t.errors_flagged_by_audit) parts.push(`Errors the audit had flagged beforehand: ${t.errors_flagged_by_audit}.`);
  parts.push(t.sufficient ? `Recommendation accuracy ${Math.round(t.accuracy_posterior_mean * 100)}% (Beta(1,1) estimate from ${t.decided} scored decisions).` : `${t.decided} of ${t.min_history} scored decisions needed before this history can adjust confidence.`);
  return parts.join(' ');
}

// Effect on a new decision: with enough history and accuracy below 50%, evidence support is lowered one level.
function applyTrackRecord(calibration, evidence, track) {
  const levels = ['Very weak', 'Weak', 'Moderate', 'Strong'];
  const note = { track: { ...track, description: describeTrack(track) }, applied: false };
  if (!track.sufficient || !evidence.estimable) { note.explanation = track.outcomes ? `Decision track record: ${describeTrack(track)} No adjustment.` : null; return note; }
  if (track.accuracy_posterior_mean < 0.5) {
    const from = calibration.applied ? calibration.calibrated_level : evidence.level;
    const i = levels.indexOf(from);
    if (i > 0) {
      calibration.applied = true; calibration.calibrated_level = levels[i - 1];
      calibration.adjustments.push(`Lowered one level (${from} → ${levels[i - 1]}): past ${track.category.replace(/_/g, ' ')} recommendations were right only ${track.correct} of ${track.decided} times (estimate ${Math.round(track.accuracy_posterior_mean * 100)}%).`);
      calibration.explanation = calibration.adjustments.join(' ');
      note.applied = true;
    }
  }
  note.explanation = `Decision track record: ${describeTrack(track)}${note.applied ? ' Evidence support was lowered one level because of it.' : ' No adjustment (accuracy is not below 50%).'}`;
  return note;
}

function recordDecisionOutcome({ ws, decision, actual, note, db, idgen }) {
  if (!ACTUALS[actual]) throw Object.assign(new Error('The outcome must be "favorable" or "unfavorable".'), { status: 400 });
  const all = db.listDecisionOutcomes(ws);
  const before = { category: trackRecord(all, decision.category), all: trackRecord(all) };
  const comparison = compareDecision(decision, actual);
  const prev = all.filter((r) => r.decision_id === decision.id);
  const rec = { id: idgen('DO'), workspace_id: ws, decision_id: decision.id, category: decision.category, actual, note: String(note || '').slice(0, 2000), comparison, supersedes: prev.length ? prev[prev.length - 1].id : null };
  db.addDecisionOutcome(rec);
  db.addEvent(ws, decision.id, 'decision_outcome_recorded', { outcome_id: rec.id, actual, error_type: comparison.error_type, supersedes_outcome: rec.supersedes });
  const after = db.listDecisionOutcomes(ws);
  const now = { category: trackRecord(after, decision.category), all: trackRecord(after) };
  const t = now.category;
  const changes = [
    `Outcome ${rec.id} appended to decision D${decision.seq}. The original decision and its audit are unchanged.${rec.supersedes ? ` It replaces the earlier report ${rec.supersedes} in the statistics (both are kept).` : ''}`,
    `${decision.category.replace(/_/g, ' ')} track record: ${before.category.outcomes} → ${t.outcomes} outcome(s); scored decisions ${before.category.decided} → ${t.decided}; correct ${before.category.correct} → ${t.correct}.`,
    t.sufficient
      ? `Future ${decision.category.replace(/_/g, ' ')} decisions: ${t.accuracy_posterior_mean < 0.5 ? `evidence support will be lowered one level (accuracy estimate ${Math.round(t.accuracy_posterior_mean * 100)}% is below 50%).` : `no downgrade (accuracy estimate ${Math.round(t.accuracy_posterior_mean * 100)}%).`}`
      : `Future decisions are not adjusted yet: ${t.decided} of ${t.min_history} scored outcomes needed.`,
    'The QRS model itself is not retrained or changed by this feedback.',
  ];
  return { record: { ...rec, created_at: new Date().toISOString() }, comparison, track_before: before, track_after: now, changes };
}

module.exports = { recordDecisionOutcome, compareDecision, trackRecord, describeTrack, applyTrackRecord, flagsAtDecision, ACTUALS, LABELS };
