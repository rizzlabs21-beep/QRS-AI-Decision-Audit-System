// Evidence support (this decision) and historical reliability (verified outcomes) are computed
// separately, from audit results and outcome records only. The model's own opinion is never used.

const RULES = {
  weights: { fact_verification: 0.5, calculation_verification: 0.3, traceability: 0.2 },
  penalties: { contradiction_high: 15, contradiction_medium: 6, source_inconsistency: 6, missing_high: 10, missing_medium: 3, assumption_high: 8, assumption_medium: 3, untraced_figure: 4 },
  caps: { missing_medium: 4, untraced_figure: 3, source_inconsistency: 2 },
  levels: [[70, 'Strong'], [45, 'Moderate'], [25, 'Weak'], [0, 'Very weak']],
  min_history: 3,
  hit_definition: 'Actual value inside the predicted range (or within ±5% of the point forecast when no range was given).',
};

function evidenceSupport(audit) {
  const chain = new Set(audit.chain);
  const facts = audit.facts.filter((f) => chain.has(f.id));
  const calcs = audit.calculations.filter((c) => chain.has(c.id));
  const factors = [];
  if (facts.length === 0 || audit.verdict === 'Insufficient Evidence' && audit.stats.verified_facts + audit.stats.user_facts === 0) {
    return { estimable: false, level: 'Not estimable', score: null, reason: facts.length === 0 ? 'The conclusion is not linked to any extracted evidence, so evidence support cannot be measured.' : 'None of the evidence could be verified or traced, so a meaningful estimate is not possible.', factors, rules: RULES };
  }
  const fv = facts.reduce((s, f) => s + (f.strength || 0), 0) / facts.length;
  const cv = calcs.length ? calcs.filter((c) => c.status === 'verified' || c.status === 'computed').length / calcs.length + 0.5 * calcs.filter((c) => c.status === 'verified_arithmetic').length / calcs.length : null;
  const tr = facts.filter((f) => f.provenance && (f.provenance.cells || f.provenance.page || f.status === 'user_provided')).length / facts.length;
  const w = RULES.weights;
  let base;
  if (cv === null) base = (fv * (w.fact_verification + w.calculation_verification) + tr * w.traceability) * 100;
  else base = (fv * w.fact_verification + cv * w.calculation_verification + tr * w.traceability) * 100;
  factors.push({ name: 'Fact verification', value: fv, effect: +(fv * 100).toFixed(0), detail: `${facts.filter((f) => f.status === 'verified').length} verified, ${facts.filter((f) => f.status === 'verified_ocr').length} verified from scans, ${facts.filter((f) => f.status === 'verified_weak').length} weakly located, ${facts.filter((f) => f.status === 'user_provided').length} user-stated, ${facts.filter((f) => !['verified', 'verified_ocr', 'verified_weak', 'user_provided'].includes(f.status)).length} unverified/contradicted of ${facts.length}` });
  factors.push({ name: 'Calculation verification', value: cv, effect: cv === null ? null : +(cv * 100).toFixed(0), detail: calcs.length ? `${calcs.filter((c) => c.status === 'verified' || c.status === 'computed').length} of ${calcs.length} reproduced from verified inputs; ${calcs.filter((c) => c.status === 'error').length} incorrect` : 'No calculations in the evidence chain (weight moved to fact verification)' });
  factors.push({ name: 'Source traceability', value: tr, effect: +(tr * 100).toFixed(0), detail: `${(tr * 100).toFixed(0)}% of inputs resolve to a specific cell, page/line or chat message` });
  const p = RULES.penalties;
  const pens = [];
  // same relevance rule as the verdict, so the score and the verdict always count the same contradictions
  const chainContra = audit.contradictions.filter((x) => require('./audit').relevantToChain(x, chain));
  const relevant = chainContra.filter((x) => x.severity !== 'info');
  const si = relevant.filter((x) => x.type === 'source_internal_inconsistency').length;
  const rest = relevant.filter((x) => x.type !== 'source_internal_inconsistency');
  const ch = rest.filter((x) => x.severity === 'high').length, cm = rest.length - ch;
  if (ch) pens.push({ name: `${ch} high-severity contradiction(s)`, points: -p.contradiction_high * ch });
  if (cm) pens.push({ name: `${cm} other contradiction(s)`, points: -p.contradiction_medium * cm });
  if (si) pens.push({ name: `${si} internal inconsistenc${si > 1 ? 'ies' : 'y'} in source documents${si > RULES.caps.source_inconsistency ? ' (capped)' : ''}`, points: -p.source_inconsistency * Math.min(si, RULES.caps.source_inconsistency) });
  const mh = audit.missing.filter((m) => m.materiality === 'high').length;
  const mm = Math.min(RULES.caps.missing_medium, audit.missing.filter((m) => m.materiality === 'medium').length);
  if (mh) pens.push({ name: `${mh} high-materiality information gap(s)`, points: -p.missing_high * mh });
  if (mm) pens.push({ name: `${mm} medium information gap(s)${audit.missing.filter((m) => m.materiality === 'medium').length > mm ? ' (capped)' : ''}`, points: -p.missing_medium * mm });
  const ah = audit.assumptions.filter((a) => a.impact === 'high').length, am = audit.assumptions.filter((a) => a.impact === 'medium').length;
  if (ah) pens.push({ name: `${ah} high-impact assumption(s)`, points: -p.assumption_high * ah });
  if (am) pens.push({ name: `${am} medium-impact assumption(s)`, points: -p.assumption_medium * am });
  const ut = Math.min(RULES.caps.untraced_figure, audit.untraced.length);
  if (ut) pens.push({ name: `${audit.untraced.length} untraced figure(s) in the answer`, points: -p.untraced_figure * ut });
  const total = Math.max(0, Math.min(100, base + pens.reduce((s, x) => s + x.points, 0)));
  // report in 5-point steps: the inputs do not justify finer precision
  const score = Math.round(total / 5) * 5;
  let level = RULES.levels.find(([t]) => score >= t)[1];
  if (audit.verdict === 'Contradicted' && (level === 'Strong' || level === 'Moderate')) level = 'Weak';
  return { estimable: true, level, score, base: Math.round(base), penalties: pens, factors, rules: RULES, note: 'Rule-based score from audit results (weights and penalties are fixed and listed). It measures evidence quality, not the probability that the conclusion is correct.' };
}

// ---------- historical reliability ----------
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}
function betacf(a, b, x) {
  const MAXIT = 200, EPS = 3e-12, FPMIN = 1e-300;
  let qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d; let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN; c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN; d = 1 / d;
    const del = d * c; h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
function ibeta(x, a, b) {
  if (x <= 0) return 0; if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
}
function betaQuantile(p, a, b) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (ibeta(mid, a, b) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

function quantile(arr, q) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

// outcomes: rows with comparison; only the latest record per prediction, excluding disputed ones
function reliabilityStats(outcomes, category = null) {
  const latest = new Map();
  for (const o of outcomes) latest.set(`${o.decision_id}|${o.prediction_id}`, o);
  let usable = [...latest.values()].filter((o) => o.verification !== 'disputed' && o.comparison && typeof o.comparison.pct_error === 'number');
  if (category) usable = usable.filter((o) => o.category === category);
  const n = usable.length;
  const hits = usable.filter((o) => o.comparison.hit).length;
  const ape = usable.map((o) => Math.abs(o.comparison.pct_error));
  const signed = usable.map((o) => o.comparison.pct_error);
  const dirs = usable.filter((o) => o.comparison.direction_correct !== null && o.comparison.direction_correct !== undefined);
  const a = hits + 1, b = n - hits + 1;
  const stats = {
    category: category || 'all', n, hits, misses: n - hits,
    document_verified: usable.filter((o) => o.verification === 'document_verified').length,
    user_reported: usable.filter((o) => o.verification === 'user_reported').length,
    excluded_disputed: [...latest.values()].filter((o) => o.verification === 'disputed' && (!category || o.category === category)).length,
    hit_rate_observed: n ? hits / n : null,
    hit_rate_posterior_mean: a / (a + b),
    hit_rate_interval_90: [betaQuantile(0.05, a, b), betaQuantile(0.95, a, b)],
    mape: n ? ape.reduce((s, x) => s + x, 0) / n : null,
    median_ape: quantile(ape, 0.5),
    ape_p80: quantile(ape, 0.8),
    bias: n ? signed.reduce((s, x) => s + x, 0) / n : null,
    direction_accuracy: dirs.length ? dirs.filter((o) => o.comparison.direction_correct).length / dirs.length : null,
    direction_n: dirs.length,
    sufficient: n >= RULES.min_history,
    prior: 'Beta(1,1) (uniform) prior on hit rate',
  };
  return stats;
}

function describeReliability(stats) {
  if (!stats.n) return `No verified outcomes recorded${stats.category !== 'all' ? ` for ${stats.category.replace(/_/g, ' ')} decisions` : ''} yet, so historical reliability is unknown.`;
  if (!stats.sufficient) return `Only ${stats.n} outcome(s) recorded${stats.category !== 'all' ? ` for ${stats.category.replace(/_/g, ' ')}` : ''} (minimum ${RULES.min_history}); too few for a meaningful reliability estimate. Observed: ${stats.hits} of ${stats.n} within range.`;
  const [lo, hi] = stats.hit_rate_interval_90;
  return `${stats.hits} of ${stats.n} predictions fell within their stated range. Estimated hit rate ${(stats.hit_rate_posterior_mean * 100).toFixed(0)}% (90% interval ${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}%). Mean absolute error ${(stats.mape * 100).toFixed(1)}%${stats.bias !== null ? `, average bias ${stats.bias > 0 ? 'under' : 'over'}-forecasting by ${(Math.abs(stats.bias) * 100).toFixed(1)}%` : ''}.`;
}

// Use verified history to calibrate the assessment of a new decision.
function calibrate(evidence, stats, predictions) {
  const out = { applied: false, adjustments: [], calibrated_level: evidence.level, calibrated_ranges: [] };
  if (!stats || !stats.sufficient) {
    out.explanation = stats && stats.n ? `History too short (${stats.n} of ${RULES.min_history} required outcomes); no calibration applied.` : 'No outcome history for comparable decisions; no calibration applied.';
    return out;
  }
  out.applied = true;
  const levels = ['Very weak', 'Weak', 'Moderate', 'Strong'];
  const idx = levels.indexOf(evidence.level);
  const [lo, hi] = stats.hit_rate_interval_90;
  if (idx >= 0) {
    if (stats.hit_rate_posterior_mean < 0.5) {
      out.calibrated_level = levels[Math.max(0, idx - 1)];
      out.adjustments.push(`Lowered one level: comparable predictions hit their range only ${stats.hits}/${stats.n} times (posterior mean ${(stats.hit_rate_posterior_mean * 100).toFixed(0)}%).`);
    } else if (lo >= 0.6) {
      out.adjustments.push(`No downgrade: comparable predictions were reliable (${stats.hits}/${stats.n} within range, 90% interval lower bound ${(lo * 100).toFixed(0)}%). History cannot raise evidence support above what the current evidence shows.`);
    } else {
      out.adjustments.push(`No level change: the track record (${stats.hits}/${stats.n}) is mixed and its interval (${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}%) is wide.`);
    }
  }
  for (const p of predictions || []) {
    if (typeof p.predicted_value !== 'number' || stats.ape_p80 === null) continue;
    const biasAdj = stats.n >= 5 && Math.abs(stats.bias) > 0.02 ? stats.bias : 0;
    const centre = p.predicted_value * (1 + biasAdj);
    const w = Math.abs(centre) * stats.ape_p80;
    out.calibrated_ranges.push({ id: p.id, model_range: [p.low ?? null, p.high ?? null], calibrated_centre: centre, calibrated_low: centre - w, calibrated_high: centre + w, basis: `±${(stats.ape_p80 * 100).toFixed(1)}% (80th percentile of past absolute errors, n=${stats.n})${biasAdj ? `; centre shifted ${(biasAdj * 100).toFixed(1)}% for historical bias` : ''}` });
  }
  out.explanation = out.adjustments.join(' ');
  return out;
}

module.exports = { evidenceSupport, reliabilityStats, describeReliability, calibrate, RULES };
