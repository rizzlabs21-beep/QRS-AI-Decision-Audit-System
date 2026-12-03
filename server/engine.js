// Orchestration: one AI model produces a structured analysis; deterministic code audits it,
// scores evidence support, applies outcome-based calibration and records an immutable trace.
const crypto = require('crypto');
const db = require('./db');
const { chatStructured } = require('./llm');
const { fileForPrompt, fmt } = require('./sources');
const { runAudit } = require('./audit');
const { evidenceSupport, reliabilityStats, describeReliability, calibrate } = require('./confidence');
const { processOutcomes, classOf } = require('./outcomes');
const { explainDecision } = require('./explain');
const { applyTrackRecord, trackRecord } = require('./feedback');

const CATEGORIES = ['revenue_forecast', 'expense_forecast', 'earnings_forecast', 'cash_flow_forecast', 'price_forecast', 'profitability_assessment', 'liquidity_assessment', 'solvency_assessment', 'valuation', 'investment_recommendation', 'trading_performance', 'expense_analysis', 'budget_variance', 'credit_risk', 'general_financial_analysis'];

const id = (p) => `${p}_${crypto.randomBytes(9).toString('base64url')}`;

const SYSTEM = `You are QRS, the analyst component of a self-auditing financial decision engine (also called QRS). If asked your name, say you are QRS. Your output is independently audited by deterministic code that re-reads every cited source cell/line, recomputes every calculation, evaluates every rule check, and flags any figure in your reply that is not linked to a recorded fact or calculation. Accuracy and traceability matter more than sounding confident.

RULES
- Use ONLY the supplied files, the user's messages, and clearly-labelled general knowledge. Never invent figures, sources, files, pages or cells.
- Every number you rely on must be a FACT with a precise source. For spreadsheets/CSVs the locator is an A1 reference exactly as shown (e.g. "P&L!C7" or "CSV!D12"); for large tables use a range locator with an aggregate ("CSV!E2:E501", aggregate "sum"|"avg"|"count"|"min"|"max"|"first"|"last"|"stdev") and an optional filter {"column": header text or letter, "op": "=="|"!="|">"|"<"|">="|"<="|"contains", "value": ...}. For PDFs/documents the locator is "p.N L<line>" using the shown line numbers, plus row_label = the label text exactly as on that line and quote = the exact line text.
- raw_value is the number exactly as it appears in the source (e.g. "1,250" or "(340)"); value is the number you use (raw × scale, negatives for parentheses). Use scale 1000/1000000 only when the document states units in thousands/millions.
- Each fact has metric (snake_case, e.g. "revenue", "net_income", "total_assets") and period (e.g. "FY2024", "Q3 2025") so the audit can detect cross-source conflicts. If two sources disagree, record BOTH as separate facts — do not silently pick one.
- Every derived figure must be a CALCULATION whose expression references fact/calculation ids, using + - * / ^ ( ) and functions abs sqrt ln exp pow min max sum avg round. Percentages: multiply by 100 and set unit "%". claimed_result is your computed value.
- If the user asserts a figure or result (e.g. "my analyst says margin is 45%"), record it as a claim of kind "user_assertion" with a rule check comparing it to your calculation, so the audit can confirm or refute it. Do not just agree.
- Claims: give each important statement a kind: fact | interpretation | assumption | prediction | recommendation | user_assertion. supported_by lists fact/calc/assumption/claim ids. A check must evaluate TRUE exactly when the claim is true (a claim that two figures differ uses "!="; a claim that one exceeds another uses ">"). When a claim can be tested numerically, add check {"left": expr, "op": "<"|">"|"<="|">="|"=="|"!=", "right": expr, "tolerance_pct": number}.
- Constraints: thresholds and rules from the user (origin "user", include their exact words as quote) or standard financial rules you apply (origin "rule"). Each has check {left, op, right} over ids.
- Predictions must be numeric, with predicted_value, low, high (a realistic range), unit, period, derived_from (a calculation id if computed), baseline_value (latest actual comparable value, if known) and assumption ids.
- missing_information: list data that would materially change the conclusion (materiality high|medium|low), each with effect = one sentence on how its absence limits the conclusion. State limitations plainly.
- conflicts: whenever two pieces of evidence disagree (including after a conversion, e.g. monthly × 12 vs an annual figure), add {"id":"V1","between":[two fact/calculation ids holding the comparable values],"description":"","handling":"how you treated the conflict and what it would take to resolve it"}. Never hide a conflict by picking one figure. A calculation that converts a figure for comparison should carry metric and period like a fact.
- Never state your own confidence level or a probability that you are right (no "confidence is high", "80% sure"). The application computes evidence support from the audit; your opinion of your own certainty is not used.
- For a decision about whether to act (approve, invest, lend, buy, sell…), set conclusion.stance: "favorable" (go ahead / approve), "unfavorable" (decline / do not proceed), "defer" (manual review, request more information) or "none" (no action recommended). Do not approve or decline automatically when material information is missing or evidence conflicts; recommend review and name the records needed.
- The reply is a concise chat answer in Markdown (max ~180 words; short bullets OK). Round sensibly for readers (percentages to 1 decimal, money to meaningful precision, e.g. $10.24m). Every figure in it must equal a fact value, calculation result or prediction. No tables in the reply — the app renders the evidence.
- If the question is not a substantive financial analysis (greeting, help, clarification), set intent "general" and decision null. If essential data is missing, still produce a decision that says so (conclusion type "insufficient_data") rather than guessing.
- When the user reports an actual outcome for an earlier prediction, set intent "outcome_report" (or "analysis_and_outcome" if they also want new analysis) and fill outcomes with decision_id (e.g. "D3"), prediction_id, actual_value (full number, scale applied), unit, and source {"type": "user_message", "quote": exact words} or {"type": "file", "file_id", "locator", "row_label", "scale"} when an uploaded file contains it. Never fabricate an outcome.
- If this analysis corrects or revises an earlier decision, set revises_decision (e.g. "D2"). Earlier records are never modified.

OUTPUT: one JSON object, no prose outside it:
{
 "intent": "analysis" | "outcome_report" | "analysis_and_outcome" | "general",
 "reply": "markdown",
 "revises_decision": null | "D#",
 "decision": null | {
  "question": "restated question",
  "category": one of ${JSON.stringify(CATEGORIES)},
  "conclusion": {"statement": "...", "type": "assessment|prediction|recommendation|calculation|insufficient_data", "stance": "favorable|unfavorable|defer|none", "rationale": "one or two sentences", "depends_on": ["CL1","P1",...], "check": null | {"left","op","right"}},
  "facts": [{"id":"F1","label":"","metric":"","period":"","raw_value":"","value":0,"scale":1,"unit":"","source":{"type":"file|user_message|model_knowledge","file_id":"","locator":"","aggregate":null,"filter":null,"row_label":"","quote":""}}],
  "calculations": [{"id":"C1","description":"","expression":"","claimed_result":0,"unit":"","metric":"","period":""}],
  "claims": [{"id":"CL1","text":"","kind":"","supported_by":[],"contradicted_by":[],"check":null}],
  "assumptions": [{"id":"A1","text":"","impact":"high|medium|low","basis":""}],
  "constraints": [{"id":"K1","description":"","origin":"user|rule","quote":"","check":{"left":"","op":"","right":""}}],
  "missing_information": [{"id":"M1","text":"","materiality":"high|medium|low","effect":""}],
  "conflicts": [{"id":"V1","between":["C1","F2"],"description":"","handling":""}],
  "predictions": [{"id":"P1","target":"","metric":"","period":"","predicted_value":0,"low":0,"high":0,"unit":"","derived_from":null,"baseline_value":null,"assumptions":[]}]
 },
 "outcomes": []
}`;

function priorDecisionsContext(ws) {
  const decisions = db.allDecisions(ws).slice(-12);
  const outcomes = db.listOutcomes(ws);
  if (!decisions.length) return 'None yet.';
  return decisions.map((d) => {
    const preds = (d.analysis.predictions || []).map((p) => {
      const os = outcomes.filter((o) => o.decision_id === d.id && o.prediction_id === p.id);
      return `   ${p.id}: ${p.target} = ${p.predicted_value} ${p.unit || ''} (range ${p.low}–${p.high}, period ${p.period || '?'})${os.length ? ` — actual recorded: ${os[os.length - 1].actual}` : ''}`;
    }).join('\n');
    const facts = (d.audit.facts || []).slice(0, 25).map((f) => `${f.id} ${f.label}=${f.audit_value}${f.status !== 'verified' ? ` [${f.status}]` : ''}`).join('; ');
    const errs = (d.audit.errors || []).filter((e) => e.established).map((e) => `${e.ref}: ${e.description}`).join(' | ');
    return `D${d.seq} [${d.category}] Q: ${d.question}\n   Conclusion: ${d.conclusion}\n   Audit verdict: ${d.verdict}${errs ? `; audit errors: ${errs}` : ''}\n   Facts: ${facts}${preds ? '\n' + preds : ''}`;
  }).join('\n');
}

function buildPrompt(ws, files, history, userText) {
  const parts = [];
  const per = Math.max(15000, Math.floor(160000 / Math.max(1, files.length)));
  parts.push('## UPLOADED FILES');
  if (!files.length) parts.push('No files uploaded.');
  for (const f of files) {
    parts.push(fileForPrompt(f, per));
    const fails = (f.checks || []).filter((c) => !c.ok);
    const passes = (f.checks || []).filter((c) => c.ok).length;
    if (f.checks && f.checks.length) parts.push(`Code-computed integrity checks for ${f.id}: ${passes} passed${fails.length ? `; FAILED: ${fails.map((c) => c.message).join(' | ')}` : ''}`);
  }
  parts.push('\n## EARLIER DECISIONS IN THIS WORKSPACE');
  parts.push(priorDecisionsContext(ws));
  parts.push('\n## RECENT CONVERSATION');
  const recent = history.slice(-10);
  parts.push(recent.length ? recent.map((m) => `${m.role.toUpperCase()}: ${String(m.content).slice(0, 1500)}`).join('\n') : '(start of conversation)');
  parts.push('\n## CURRENT USER MESSAGE');
  parts.push(userText);
  return parts.join('\n');
}

// Assistant message for a run that could not finish. It carries what the browser needs to offer Retry.
function failureMessage(ws, chatId, userMsgId, fileIds, err, kind) {
  const timeout = kind === 'timeout' || (err && err.kind === 'timeout');
  const text = kind === 'interrupted'
    ? 'This analysis was interrupted before it finished (the server restarted). No decision was recorded. Use Retry to run it again.'
    : `The analysis could not be completed: ${err.message}${/[.!?]$/.test(err.message) ? '' : '.'} No decision was recorded. Use Retry to run it again.`;
  return { id: id('m'), workspace_id: ws, chat_id: chatId, role: 'assistant', content: text, meta: { kind: 'error', error: kind === 'interrupted' ? 'Interrupted by a server restart.' : err.message, error_kind: kind || (err && err.kind) || 'error', timeout, retry: { message_id: userMsgId, file_ids: fileIds || [] } } };
}

// ctx: { retryOf: id of an earlier user message to run again, cancelled(): true once the job has been given up }
async function handleMessage(ws, userText, attachedFileIds = [], stage = () => {}, chatId = null, ctx = {}) {
  const files = db.activeFiles(ws);
  {
    const used = attachedFileIds.length ? files.filter((f) => attachedFileIds.includes(f.id)) : files;
    const checks = used.flatMap((f) => f.checks || []);
    stage('context', {
      sources: used.map((f) => ({ id: f.id, name: f.name, status: f.status, ocr: Boolean(f.extract && f.extract.ocr) })),
      readable: used.filter((f) => f.status !== 'failed').length,
      checks_passed: checks.filter((c) => c.ok).length,
      checks_failed: checks.filter((c) => !c.ok && c.severity !== 'info').length,
      prior_decisions: db.listDecisions(ws).length,
    });
  }
  let history = db.listMessages(ws, chatId);
  let userMsgId;
  const again = ctx.retryOf && history.find((m) => m.id === ctx.retryOf && m.role === 'user');
  if (again) {
    // Retry: the question is already in the conversation; it is not stored twice.
    userMsgId = again.id; userText = again.content;
    history = history.slice(0, history.indexOf(again));
  } else {
    userMsgId = id('m');
    db.addMessage({ id: userMsgId, workspace_id: ws, chat_id: chatId, role: 'user', content: userText, meta: { files: attachedFileIds } });
  }
  ctx.userMsgId = userMsgId;
  const userTexts = [...history.filter((m) => m.role === 'user').map((m) => m.content), userText];

  let modelOut, model;
  try {
    stage('model');
    const r = await chatStructured([{ role: 'system', content: SYSTEM }, { role: 'user', content: buildPrompt(ws, files, history, userText) }]);
    modelOut = r.data; model = r.model;
  } catch (e) {
    if (ctx.cancelled && ctx.cancelled()) return { message: null };
    const msg = failureMessage(ws, chatId, userMsgId, attachedFileIds, e);
    db.addMessage(msg);
    return { message: msg };
  }
  if (ctx.cancelled && ctx.cancelled()) return { message: null }; // the job already reported a timeout

  const reply = typeof modelOut.reply === 'string' ? modelOut.reply : '';
  const meta = { kind: 'general', intent: modelOut.intent || 'general' };
  let decisionSummary = null;

  // 1) outcome reports
  if (Array.isArray(modelOut.outcomes) && modelOut.outcomes.length) {
    stage('outcomes');
    const results = processOutcomes({ ws, specs: modelOut.outcomes, userText, files, db, messageId: userMsgId, idgen: id });
    stage('outcomes_result', { recorded: results.filter((r) => r.ok).length, rejected: results.filter((r) => !r.ok).length, hits: results.filter((r) => r.ok && r.comparison.hit).length });
    meta.outcomes = results;
    meta.kind = 'outcome';
  }

  // 2) substantive analysis → audit
  const dec = modelOut.decision;
  if (dec && typeof dec === 'object' && (dec.conclusion || dec.facts)) {
    try {
      dec.category = CATEGORIES.includes(dec.category) ? dec.category : 'general_financial_analysis';
      stage('audit');
      const audit = runAudit({ analysis: dec, files, userTexts, replyText: reply });
      {
        const st = audit.stats;
        const contra = audit.contradictions.filter((x) => x.severity !== 'info').length;
        stage('audit_result', {
          tracing: { total: st.chain_facts, verified: st.verified_facts, user: st.user_facts, mismatched: audit.facts.filter((f) => f.status === 'mismatch').length },
          calcs: { total: st.calcs, reproduced: st.calcs_verified, errors: st.calc_errors },
          contradictions: { found: contra },
          missing: { total: audit.missing.length, high: audit.missing.filter((m) => m.materiality === 'high').length },
          verdict: audit.verdict,
        });
      }
      stage('confidence');
      const evidence = evidenceSupport(audit);
      stage('confidence_result', { estimable: evidence.estimable, level: evidence.level, score: evidence.score });
      const outcomes = db.listOutcomes(ws);
      const classes = [...new Set(audit.predictions.map((p) => classOf(p)))];
      const histAll = reliabilityStats(outcomes);
      const perClass = classes.map((c) => { const s = reliabilityStats(outcomes, c); return { ...s, description: describeReliability(s) }; });
      const primary = perClass[0] || null;
      const calibration = primary ? calibrate(evidence, primary, audit.predictions) : { applied: false, adjustments: [], calibrated_level: evidence.level, calibrated_ranges: [], explanation: 'This decision makes no numeric prediction, so there is no comparable outcome history to calibrate against.' };
      // ranges for predictions of other classes
      if (primary) for (const s of perClass.slice(1)) { const c2 = calibrate(evidence, s, audit.predictions.filter((p) => classOf(p) === s.category)); calibration.calibrated_ranges.push(...c2.calibrated_ranges); }
      const confidence = {
        evidence,
        historical: primary ? { ...primary, classes: perClass, overall: { ...histAll, description: describeReliability(histAll) } } : { n: 0, category: null, sufficient: false, description: 'Not applicable: no numeric prediction in this decision. Historical reliability is tracked for predictions with verified outcomes.', classes: [], overall: { ...histAll, description: describeReliability(histAll) } },
        calibration,
        self_reported_model_confidence: 'not used',
      };
      // recorded outcomes of earlier decisions in this category (approve/decline calls) can lower the level too
      confidence.track_record = applyTrackRecord(calibration, evidence, trackRecord(db.listDecisionOutcomes(ws), dec.category));
      const seq = db.nextSeq(ws);
      let supersedes = null;
      if (modelOut.revises_decision) {
        const prev = db.allDecisions(ws).find((d) => `D${d.seq}` === String(modelOut.revises_decision).toUpperCase() || d.id === modelOut.revises_decision);
        if (prev) supersedes = prev.id;
      }
      const decisionId = id('dec');
      const usedFiles = new Set(audit.facts.map((f) => f.provenance && f.provenance.file_id).filter(Boolean));
      const trace = {
        reply,
        inputs: {
          user_message: userText,
          files: files.map((f) => ({ id: f.id, name: f.name, sha256: f.sha256, status: f.status, used: usedFiles.has(f.id) })),
          prior_decisions_in_context: db.allDecisions(ws).slice(-12).map((d) => `D${d.seq}`),
        },
      };
      const d = { id: decisionId, workspace_id: ws, chat_id: chatId, seq, created_at: db.now(), question: dec.question || userText, category: dec.category, conclusion: (dec.conclusion && dec.conclusion.statement) || '', verdict: audit.verdict, evidence_level: calibration.applied ? calibration.calibrated_level : evidence.level, model, supersedes, analysis: dec, audit, confidence, trace, message_id: userMsgId };
      stage('record');
      if (ctx.cancelled && ctx.cancelled()) return { message: null };
      db.addDecision(d);
      db.addEvent(ws, decisionId, 'created', { verdict: audit.verdict });
      if (supersedes) { db.addEvent(ws, supersedes, 'superseded_by', { decision_id: decisionId, seq }); db.addEvent(ws, decisionId, 'supersedes', { decision_id: supersedes }); }
      decisionSummary = summarise(d, explainDecision(d, files));
      meta.kind = meta.kind === 'outcome' ? 'analysis_and_outcome' : 'analysis';
      meta.decision = decisionSummary;
    } catch (e) {
      stage('audit_failed', { error: e.message });
      meta.audit_error = `The independent audit failed to run (${e.message}). The answer below is UNAUDITED and no decision was recorded.`;
      console.error('audit error', e);
    }
  } else if (reply) {
    // no structured decision: still flag unsupported figures in a general reply
    const a = runAudit({ analysis: {}, files: [], userTexts, replyText: reply });
    if (a.untraced.length) meta.unaudited_figures = a.untraced.map((u) => u.raw);
  }

  const msg = { id: id('m'), workspace_id: ws, chat_id: chatId, role: 'assistant', content: reply || '(no reply)', meta };
  db.addMessage(msg);
  return { message: msg };
}

function summarise(d, ex = null) {
  const a = d.audit;
  return {
    ...(ex ? { effect: { status: ex.audit_effect.status, headline: ex.audit_effect.headline, final: ex.audit_effect.final_stance, analysis: ex.audit_effect.analysis_stance }, synthetic_demo: ex.synthetic_demo } : {}),
    id: d.id, seq: d.seq, verdict: d.verdict, category: d.category, conclusion: d.conclusion, created_at: d.created_at,
    evidence: { level: d.confidence.evidence.level, score: d.confidence.evidence.score, estimable: d.confidence.evidence.estimable },
    calibrated_level: d.confidence.calibration.applied ? d.confidence.calibration.calibrated_level : null,
    historical: d.confidence.historical.description,
    stats: a.stats, errors: a.errors.length, contradictions: a.contradictions.length,
    key_figures: a.calculations.slice(0, 6).map((c) => ({ id: c.id, label: c.description, claimed: c.claimed, recomputed: c.recomputed, unit: c.unit, status: c.status })),
    predictions: a.predictions.map((p) => ({ id: p.id, target: p.target, value: p.predicted_value, low: p.low, high: p.high, unit: p.unit })),
  };
}

module.exports = { handleMessage, summarise, failureMessage, CATEGORIES };
