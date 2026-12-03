const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const { parseFile } = require('./parsers');
const { integrityChecks } = require('./sources');
const { handleMessage, summarise, failureMessage } = require('./engine');
const { buildGraph } = require('./graph');
const { buildTrace, markdownReport } = require('./report');
const { reliabilityStats, describeReliability, RULES } = require('./confidence');
const { explainDecision } = require('./explain');
const { recordDecisionOutcome, trackRecord, describeTrack } = require('./feedback');
const { processOutcomes } = require('./outcomes');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(db.DATA_DIR, 'uploads'),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
  }),
  limits: { fileSize: 25 * 1024 * 1024, files: 10 },
});

// A workspace is an unguessable random key held by the browser. It scopes all data; it is not an account.
function ws(req, res, next) {
  const k = String(req.get('x-workspace') || '');
  if (!/^[a-f0-9]{40,64}$/.test(k)) return res.status(400).json({ error: 'Missing or invalid workspace key.' });
  req.ws = crypto.createHash('sha256').update(k).digest('hex').slice(0, 40);
  res.setHeader('Cache-Control', 'no-store');
  next();
}

const fileView = (f) => ({ id: f.id, name: f.name, size: f.size, kind: f.kind, status: f.status, issues: f.issues, checks: f.checks, created_at: f.created_at, ocr: f.ocr || (f.extract && f.extract.ocr) || null });

app.post('/api/files', ws, (req, res) => {
  upload.array('files', 10)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 25 MB).' : err.message });
    const out = [];
    for (const up of req.files || []) {
      const name = Buffer.from(up.originalname, 'latin1').toString('utf8').replace(/[^\w.\-() &]+/g, '_').slice(0, 120);
      try { fs.chmodSync(up.path, 0o600); } catch {}
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(up.path)).digest('hex');
      const parsed = await parseFile(up.path, name);
      const id = `file_${crypto.randomBytes(5).toString('hex')}`;
      const extract = { sheets: parsed.sheets, pages: parsed.pages, ocr: parsed.ocr || null, validation: parsed.validation || null };
      const rec = { id, workspace_id: req.ws, name, size: up.size, path: up.path, kind: parsed.kind, status: parsed.status, issues: parsed.issues || [], extract, sha256 };
      rec.checks = parsed.status === 'failed' ? [] : integrityChecks(rec);
      db.addFile(rec);
      out.push(fileView({ ...rec, created_at: db.now() }));
    }
    res.json({ files: out });
  });
});

app.get('/api/files', ws, (req, res) => res.json({ files: db.listFiles(req.ws).map(fileView) }));

app.get('/api/files/:id/preview', ws, (req, res) => {
  const f = db.getFile(req.ws, req.params.id);
  if (!f || f.deleted_at) return res.status(404).json({ error: 'Not found' });
  const ex = f.extract || {};
  res.json({
    id: f.id, name: f.name, status: f.status, issues: f.issues, checks: f.checks, ocr: ex.ocr || null,
    sheets: (ex.sheets || []).map((s) => ({ name: s.name, nrows: s.nrows, ncols: s.ncols, rows: s.rows.slice(0, 300) })),
    pages: (ex.pages || []).slice(0, 60),
  });
});

app.delete('/api/files/:id', ws, (req, res) => { db.deleteFile(req.ws, req.params.id); res.json({ ok: true }); });

// Conversations. A chat is created on the first message sent from a "New chat" view.
app.get('/api/chats', ws, (req, res) => {
  const decs = db.listDecisions(req.ws);
  const chats = db.listChats(req.ws).map((c) => {
    const ds = decs.filter((d) => d.chat_id === c.id);
    return { id: c.id, created_at: c.created_at, updated_at: c.updated_at || (ds[0] && ds[0].created_at) || c.created_at, title: (c.title || (ds.length ? ds[ds.length - 1].question : '') || '').slice(0, 120), messages: c.messages, decisions: ds.map((d) => ({ id: d.id, seq: d.seq, verdict: d.verdict })) };
  }).filter((c) => c.messages > 0 || c.decisions.length).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  res.json({ chats });
});
app.get('/api/messages', ws, (req, res) => {
  const chat = db.getChat(req.ws, String(req.query.chat || ''));
  res.json({ chat_id: chat ? chat.id : null, messages: chat ? db.listMessages(req.ws, chat.id) : [] });
});

// Chat requests run as jobs so the browser can show the real stage of the pipeline.
const jobs = new Map();
const JOB_DEADLINE_MS = (Number(process.env.LLM_TOTAL_TIMEOUT_MS) || require('./llm').TOTAL_MS) + 45000; // model limit + audit time
const running = new Set();
const activeJob = new Map(); // workspace -> running job id
// Start one analysis run as a background job. Throws {status} errors for the HTTP layer.
function startJob(wsId, { text, fileIds = [], chatId = null, retryOf = null }) {
  if (running.has(wsId)) throw Object.assign(new Error('An analysis is already running for this workspace.'), { status: 409 });
  if (chatId && !db.getChat(wsId, chatId)) throw Object.assign(new Error('That conversation no longer exists.'), { status: 404 });
  if (!chatId) chatId = db.createChat(wsId);
  if (retryOf && !db.listMessages(wsId, chatId).some((m) => m.id === retryOf && m.role === 'user')) throw Object.assign(new Error('The question to retry was not found in this conversation.'), { status: 404 });
  running.add(wsId);
  const jobId = crypto.randomBytes(12).toString('hex');
  const job = { ws: wsId, chat_id: chatId, stages: [], done: false, result: null, error: null, started: Date.now(), deadline: Date.now() + JOB_DEADLINE_MS };
  jobs.set(jobId, job); activeJob.set(wsId, jobId);
  const ctx = { retryOf, cancelled: () => job.done };
  let guard = null;
  const finish = () => { if (job.done) return false; job.done = true; clearTimeout(guard); running.delete(wsId); if (activeJob.get(wsId) === jobId) activeJob.delete(wsId); setTimeout(() => jobs.delete(jobId), 10 * 60 * 1000); return true; };
  // Safety net: whatever happens inside the pipeline, the job ends with a stored, retryable result.
  const fail = (err, kind) => {
    if (job.done) return;
    const msg = failureMessage(wsId, chatId, ctx.userMsgId || retryOf, fileIds, err, kind);
    if (ctx.userMsgId || retryOf) db.addMessage(msg);
    job.result = { message: msg }; finish();
  };
  guard = setTimeout(() => fail(Object.assign(new Error(`No result within ${Math.round(JOB_DEADLINE_MS / 1000)} seconds, so the run was stopped`), { kind: 'timeout' }), 'timeout'), JOB_DEADLINE_MS);
  handleMessage(wsId, text, fileIds, (st, d) => job.stages.push({ s: st, t: Date.now() - job.started, ...(d ? { d } : {}) }), chatId, ctx)
    .then((r) => { if (job.done) return; if (!r || !r.message) return fail(new Error('The run ended without a result')); job.result = r; finish(); })
    .catch((e) => { console.error(e); fail(Object.assign(new Error(`Unexpected server error: ${e.message}`), { kind: 'server' }), 'server'); });
  return { job: jobId, chat_id: chatId, deadline_ms: JOB_DEADLINE_MS };
}
const sendErr = (res, e) => { if (!e.status) console.error(e); res.status(e.status || 500).json({ error: e.message }); };

app.post('/api/chat', ws, (req, res) => {
  const text = String((req.body && req.body.text) || '').trim().slice(0, 8000);
  const retryOf = req.body && req.body.retry_of ? String(req.body.retry_of) : null;
  if (!text && !retryOf) return res.status(400).json({ error: 'Empty message.' });
  try { res.json(startJob(req.ws, { text, fileIds: Array.isArray(req.body.file_ids) ? req.body.file_ids : [], chatId: req.body.chat_id ? String(req.body.chat_id) : null, retryOf })); } catch (e) { sendErr(res, e); }
});

// One-click demo: the synthetic documents in samples/demo are added to the workspace (once) and analysed in a new chat.
const DEMO_DIR = path.join(__dirname, '..', 'samples', 'demo');
const DEMO_QUESTION = 'SYNTHETIC DEMO CASE (fictional applicant). Using the four attached documents, should this applicant receive a small-business loan? Identify any conflicting evidence and how it should be handled, list the missing information and its effect on the decision, state the limitations, and cite the source of every point.';
// fingerprints of the shipped demo documents: a decision made from any of them is a demo decision
const DEMO_SHAS = new Set(fs.readdirSync(DEMO_DIR).filter((n) => /^DEMO_.*\.txt$/.test(n)).map((n) => crypto.createHash('sha256').update(fs.readFileSync(path.join(DEMO_DIR, n))).digest('hex')));
app.get('/api/demo', (req, res) => res.json({ text: DEMO_QUESTION, files: fs.readdirSync(DEMO_DIR).filter((n) => /^DEMO_.*\.txt$/.test(n)).sort() }));
app.post('/api/demo', ws, async (req, res) => {
  try {
    if (running.has(req.ws)) throw Object.assign(new Error('An analysis is already running for this workspace.'), { status: 409 });
    const have = db.activeFiles(req.ws);
    const ids = [];
    for (const name of fs.readdirSync(DEMO_DIR).filter((n) => /^DEMO_.*\.txt$/.test(n)).sort()) {
      const buf = fs.readFileSync(path.join(DEMO_DIR, name));
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const existing = have.find((f) => f.sha256 === sha256 && f.name === name);
      if (existing) { ids.push(existing.id); continue; }
      const dest = path.join(db.DATA_DIR, 'uploads', crypto.randomBytes(16).toString('hex'));
      fs.writeFileSync(dest, buf, { mode: 0o600 });
      const parsed = await parseFile(dest, name);
      const id = `file_${crypto.randomBytes(5).toString('hex')}`;
      const rec = { id, workspace_id: req.ws, name, size: buf.length, path: dest, kind: parsed.kind, status: parsed.status, issues: parsed.issues || [], extract: { sheets: parsed.sheets, pages: parsed.pages, ocr: parsed.ocr || null, validation: parsed.validation || null }, sha256 };
      rec.checks = parsed.status === 'failed' ? [] : integrityChecks(rec);
      db.addFile(rec);
      ids.push(id);
    }
    res.json({ ...startJob(req.ws, { text: DEMO_QUESTION, fileIds: ids }), text: DEMO_QUESTION, file_ids: ids, synthetic_demo: true });
  } catch (e) { sendErr(res, e); }
});
app.get('/api/jobs/active', ws, (req, res) => { const id = activeJob.get(req.ws); const j = id && jobs.get(id); res.json(j && !j.done ? { job: id, chat_id: j.chat_id } : { job: null }); });
app.get('/api/jobs/:id', ws, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.ws !== req.ws) return res.status(404).json({ error: 'Job not found' });
  res.json({ done: j.done, chat_id: j.chat_id, stages: j.stages, elapsed: Date.now() - j.started, deadline_in: Math.max(0, j.deadline - Date.now()), result: j.result, error: j.error });
});
app.post('/api/workspace/erase', ws, (req, res) => {
  if (running.has(req.ws)) return res.status(409).json({ error: 'Wait for the running analysis to finish.' });
  db.eraseWorkspace(req.ws); res.json({ ok: true });
});

app.get('/api/decisions', ws, (req, res) => {
  const outs = db.listOutcomes(req.ws);
  res.json({ decisions: db.listDecisions(req.ws).map(({ input_files, ...d }) => ({ ...d, synthetic_demo: (() => { try { return (JSON.parse(input_files || '[]') || []).some((f) => DEMO_SHAS.has(f.sha256)); } catch { return false; } })(), outcomes: outs.filter((o) => o.decision_id === d.id).length, hits: outs.filter((o) => o.decision_id === d.id && o.comparison && o.comparison.hit).length })) });
});

function fullDecision(wsId, id) {
  const d = db.getDecision(wsId, id);
  if (!d) return null;
  const outcomes = db.outcomesFor(wsId, id);
  const events = db.eventsFor(wsId, id);
  const decisionOutcomes = db.decisionOutcomesFor(wsId, id);
  const files = ((d.trace && d.trace.inputs && d.trace.inputs.files) || []).map((f) => db.getFile(wsId, f.id)).filter(Boolean);
  const explain = explainDecision(d, files);
  const all = db.listDecisionOutcomes(wsId);
  const track = { category: trackRecord(all, d.category), all: trackRecord(all) };
  track.description = describeTrack(track.category);
  return { d, outcomes, events, decisionOutcomes, explain, track };
}

app.delete('/api/decisions/:id', ws, (req, res) => {
  if (running.has(req.ws)) return res.status(409).json({ error: 'Wait for the running analysis to finish.' });
  const ok = db.deleteDecision(req.ws, req.params.id, (outs, cat) => reliabilityStats(outs, cat));
  if (!ok) return res.status(404).json({ error: 'Decision not found' });
  res.json({ ok: true });
});
app.get('/api/decisions/:id', ws, (req, res) => {
  const r = fullDecision(req.ws, req.params.id);
  if (!r) return res.status(404).json({ error: 'Decision not found' });
  const { d, outcomes, events, decisionOutcomes, explain, track } = r;
  res.json({ decision: { ...d, summary: summarise(d, explain) }, outcomes, events, graph: buildGraph(d, outcomes), explain, decision_outcomes: decisionOutcomes, track });
});

// Actual outcome of a decision, entered by the user after the fact. Optionally also the actual value of a forecast.
app.post('/api/decisions/:id/outcome', ws, (req, res) => {
  try {
    if (running.has(req.ws)) throw Object.assign(new Error('Wait for the running analysis to finish.'), { status: 409 });
    const d = db.getDecision(req.ws, req.params.id);
    if (!d) throw Object.assign(new Error('Decision not found'), { status: 404 });
    const b = req.body || {};
    const idgen = (p) => `${p}_${crypto.randomBytes(6).toString('base64url')}`;
    const out = recordDecisionOutcome({ ws: req.ws, decision: d, actual: String(b.actual || ''), note: b.note, db, idgen });
    if (b.prediction_id && b.actual_value !== undefined && b.actual_value !== '' && b.actual_value !== null) {
      const pred = (d.analysis.predictions || []).find((p) => p.id === String(b.prediction_id));
      const v = Number(String(b.actual_value).replace(/[,\s$€£]/g, ''));
      if (!pred || !Number.isFinite(v)) throw Object.assign(new Error('The forecast or its actual value is not valid.'), { status: 400 });
      const text = `Actual ${pred.target}: ${v}`; // entered in the outcome form; recorded as user-reported
      out.forecast = processOutcomes({ ws: req.ws, specs: [{ decision_id: d.id, prediction_id: pred.id, actual_value: v, unit: pred.unit, source: { type: 'user_message', quote: text } }], userText: text, files: [], db, messageId: null, idgen })[0];
      if (out.forecast && out.forecast.ok) out.changes.splice(2, 0, `Forecast ${pred.id}: ${out.forecast.comparison.hit ? 'inside' : 'outside'} its range (error ${(out.forecast.comparison.pct_error * 100).toFixed(1)}%). ${out.forecast.reliability.change}`);
    }
    res.json(out);
  } catch (e) { sendErr(res, e); }
});

app.get('/api/track-record', ws, (req, res) => {
  const all = db.listDecisionOutcomes(req.ws);
  const cats = [...new Set(all.map((r) => r.category))];
  res.json({ overall: { ...trackRecord(all), description: describeTrack(trackRecord(all)) }, categories: cats.map((c) => { const t = trackRecord(all, c); return { ...t, description: describeTrack(t) }; }) });
});

app.get('/api/decisions/:id/trace.json', ws, (req, res) => {
  const r = fullDecision(req.ws, req.params.id);
  if (!r) return res.status(404).json({ error: 'Decision not found' });
  res.setHeader('Content-Disposition', `attachment; filename="decision-D${r.d.seq}-trace.json"`);
  res.json(buildTrace(r.d, r.outcomes, r.events, { explain: r.explain, decisionOutcomes: r.decisionOutcomes, track: r.track }));
});

app.get('/api/decisions/:id/report.md', ws, (req, res) => {
  const r = fullDecision(req.ws, req.params.id);
  if (!r) return res.status(404).json({ error: 'Decision not found' });
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="decision-D${r.d.seq}-audit.md"`);
  res.send(markdownReport(r.d, r.outcomes, { explain: r.explain, decisionOutcomes: r.decisionOutcomes }));
});

app.get('/api/reliability', ws, (req, res) => {
  const outs = db.listOutcomes(req.ws);
  const cats = [...new Set(outs.map((o) => o.category))];
  const overall = reliabilityStats(outs);
  res.json({
    overall: { ...overall, description: describeReliability(overall) },
    categories: cats.map((c) => { const s = reliabilityStats(outs, c); return { ...s, description: describeReliability(s) }; }),
    snapshots: db.listSnapshots(req.ws),
    outcomes: outs.map((o) => ({ id: o.id, decision_id: o.decision_id, prediction_id: o.prediction_id, category: o.category, actual: o.actual, verification: o.verification, comparison: o.comparison, created_at: o.created_at })),
    rules: RULES,
  });
});

const pub = path.join(__dirname, '..', 'public');
app.use('/vendor/cytoscape.min.js', (req, res) => res.sendFile(path.join(__dirname, '..', 'node_modules/cytoscape/dist/cytoscape.min.js')));
app.use('/vendor/marked.min.js', (req, res) => res.sendFile(path.join(__dirname, '..', 'node_modules/marked/lib/marked.umd.js')));
app.use('/vendor/purify.min.js', (req, res) => res.sendFile(path.join(__dirname, '..', 'node_modules/dompurify/dist/purify.min.js')));
app.use('/vendor/three', express.static(path.join(__dirname, '..', 'node_modules/three/build')));
app.use('/vendor/three-addons', express.static(path.join(__dirname, '..', 'node_modules/three/examples/jsm')));
app.get('/api/engine', (req, res) => {
  const { execFileSync } = require('child_process');
  let ocr = false;
  try { execFileSync('tesseract', ['--version'], { stdio: 'ignore', timeout: 3000 }); ocr = true; } catch {}
  res.json({ model_configured: Boolean(process.env.LLM_URL || process.env.BASHTV_FREE_LLM_URL), ocr });
});
app.get('/api/rules', (req, res) => res.json(require('./rules').methodology()));
console.log(`file checks refreshed for ${db.recheckAllFiles(integrityChecks)} stored file(s)`);
// A run cut off by a restart leaves a question with no answer. Close it with a retryable message.
{
  let n = 0;
  for (const m of db.unansweredQuestions()) { db.addMessage(failureMessage(m.workspace_id, m.chat_id, m.id, (m.meta && m.meta.files) || [], null, 'interrupted')); n++; }
  if (n) console.log(`${n} interrupted run(s) marked for retry`);
}
// Stored spreadsheets and CSV files uploaded before the Python validator existed: validate them once from
// the original file, then refresh their checks. Runs in the background; requests are served meanwhile.
(async () => {
  const { python } = require('./verify');
  let n = 0;
  for (const f of db.filesNeedingValidation()) {
    const v = await python(f.path, f.name);
    if (!v) continue;
    db.setFileValidation(f.id, v, (x) => integrityChecks(x));
    n++;
  }
  if (n) console.log(`python validation added to ${n} stored file(s)`);
})().catch((e) => console.error('background validation', e.message));
app.use(express.static(pub, { index: 'index.html' }));

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => console.log(`listening on ${PORT}`));
