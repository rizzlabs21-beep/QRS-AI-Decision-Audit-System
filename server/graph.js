// Evidence graph generated from the stored analysis, audit and outcome records of one decision.
const { fmt } = require('./sources');
const { refsOf } = require('./expr');

function buildGraph(decision, outcomes) {
  const a = decision.audit;
  const nodes = [], edges = [];
  const has = new Set();
  const node = (id, type, label, status, data) => { if (has.has(id)) return; has.add(id); nodes.push({ id, type, label, status, data }); };
  const edge = (source, target, rel, status) => { if (source !== target) edges.push({ id: `${source}->${target}:${rel}`, source, target, rel, status }); };

  node('conclusion', 'conclusion', `Conclusion · ${a.verdict}`, a.verdict, { statement: a.conclusion.statement, verdict: a.verdict, reasons: a.verdict_reasons, evidence_support: decision.confidence && decision.confidence.evidence });

  for (const f of a.facts) {
    if (f.provenance && f.provenance.file_id) {
      const sid = `file:${f.provenance.file_id}`;
      node(sid, 'source', f.provenance.file_name || f.provenance.file_id, 'source', { file_id: f.provenance.file_id, name: f.provenance.file_name });
    }
    if (f.source_type === 'user_message') node('source:chat', 'source', 'User messages', 'source', { name: 'Chat input from the user' });
  }
  for (const f of a.facts) {
    node(f.id, 'fact', `${f.id} ${f.label || ''}`.trim(), f.status, f);
    if (f.provenance && f.provenance.file_id) {
      const loc = f.provenance.locator_corrected || (f.provenance.cells && f.provenance.cells.length === 1 ? f.provenance.cells[0] : null) || (f.provenance.page ? `p.${f.provenance.page}${f.provenance.line ? ' L' + f.provenance.line : ''}` : f.provenance.locator);
      if (loc) {
        const lid = `loc:${f.provenance.file_id}:${loc}`;
        node(lid, 'location', loc, 'source', { file_name: f.provenance.file_name, locator: loc, text: f.provenance.text, cells: f.provenance.cells, context: f.provenance.context });
        edge(`file:${f.provenance.file_id}`, lid, 'contains', 'neutral');
        edge(lid, f.id, 'extracted as', f.status);
      } else edge(`file:${f.provenance.file_id}`, f.id, 'cited for', f.status);
    }
    if (f.source_type === 'user_message') edge('source:chat', f.id, 'stated', f.status);
  }
  for (const c of a.calculations) {
    node(c.id, 'calculation', `${c.id} ${c.description || ''}`.trim(), c.status, c);
    for (const i of c.inputs || []) edge(i.id, c.id, 'input to', i.status);
  }
  for (const k of a.constraints) {
    node(k.id, 'constraint', `${k.id} ${k.description || ''}`, k.status, k);
    const spec = (decision.analysis.constraints || []).find((x) => x.id === k.id) || {};
    const ch = spec.check || spec;
    const refs = new Set([...refsOf(ch.left ?? ch.expression ?? ''), ...refsOf(ch.right ?? '')]);
    for (const r of refs) edge(r, k.id, 'tested by', k.status);
    edge(k.id, 'conclusion', k.status === 'violated' ? 'violated' : 'constrains', k.status);
  }
  for (const as of a.assumptions) node(as.id, 'assumption', `${as.id} ${as.text}`.slice(0, 80), 'assumption', as);
  for (const cl of a.claims) {
    node(cl.id, 'claim', `${cl.id} ${cl.text}`.slice(0, 90), cl.status, cl);
    for (const s of cl.supported_by) edge(s, cl.id, 'supports', cl.status === 'contradicted' ? 'bad' : 'support');
    for (const s of cl.contradicted_by) edge(s, cl.id, 'contradicts', 'bad');
  }
  for (const p of a.predictions) {
    node(p.id, 'prediction', `${p.id} ${p.target}: ${fmt(p.predicted_value)}`, p.status, p);
    if (p.derived_from) edge(p.derived_from, p.id, 'derives', p.status === 'inconsistent' ? 'bad' : 'support');
    for (const asId of p.assumptions || []) edge(asId, p.id, 'assumes', 'assumption');
    edge(p.id, 'conclusion', 'predicts', 'support');
  }
  for (const as of a.assumptions) for (const u of as.used_by || []) if (has.has(u) && !a.predictions.find((p) => p.id === u)) edge(as.id, u, 'assumed by', 'assumption');
  for (const d of a.conclusion.depends_on) edge(d, 'conclusion', 'basis of', (a.conclusion.dependency_status.find((x) => x.id === d) || {}).st);
  for (const as of a.assumptions) if (!(as.used_by || []).length) edge(as.id, 'conclusion', 'assumed', 'assumption');
  for (const x of a.contradictions) {
    node(x.id, 'contradiction', `${x.id} ${x.type.replace(/_/g, ' ')}`, 'contradiction', x);
    for (const r of x.refs) { edge(x.id, r, 'conflicts with', 'bad'); if (has.has(`file:${r}`)) edge(x.id, `file:${r}`, 'found in', 'bad'); }
    if (!x.refs.some((r) => has.has(r) || has.has(`file:${r}`))) edge(x.id, 'conclusion', 'weakens', 'bad');
  }
  const missing = a.missing.slice(0, 14);
  missing.forEach((m, i) => {
    const id = `missing:${i}`;
    node(id, 'missing', m.text.slice(0, 70), m.materiality, m);
    const ref = /\b([FC]L?\d+|K\d+)\b/.exec(m.id || '');
    if (ref && has.has(ref[1])) edge(id, ref[1], 'gap in', 'missing'); else edge(id, 'conclusion', 'gap in', 'missing');
  });
  for (const o of outcomes || []) {
    node(`out:${o.id}`, 'outcome', `Actual ${fmt(o.actual)} (${o.comparison.hit ? 'hit' : 'miss'})`, o.comparison.hit ? 'hit' : 'miss', o);
    edge(o.prediction_id, `out:${o.id}`, `actual ${o.verification.replace(/_/g, ' ')}`, o.comparison.hit ? 'support' : 'bad');
  }
  const seen = new Set();
  const valid = edges.filter((e) => has.has(e.source) && has.has(e.target) && !seen.has(e.id) && seen.add(e.id));
  return { nodes, edges: valid };
}

module.exports = { buildGraph };
