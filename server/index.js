const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const { parseFile } = require('./parsers');
const { integrityChecks } = require('./sources');
const { handleMessage, summarise } = require('./engine');
const { buildGraph } = require('./graph');
const { buildTrace, markdownReport } = require('./report');
const { reliabilityStats, describeReliability, RULES } = require('./confidence');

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
      const extract = { sheets: parsed.sheets, pages: parsed.pages, ocr: parsed.ocr || null };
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
const running = new Set();
const activeJob = new Map(); // workspace -> running job id
app.post('/api/chat', ws, (req, res) => {
  const text = String((req.body && req.body.text) || '').trim().slice(0, 8000);
  if (!text) return res.status(400).json({ error: 'Empty message.' });
  if (running.has(req.ws)) return res.status(409).json({ error: 'An analysis is already running for this workspace.' });
  let chatId = req.body && req.body.chat_id ? String(req.body.chat_id) : null;
  if (chatId && !db.getChat(req.ws, chatId)) return res.status(404).json({ error: 'That conversation no longer exists.' });
  if (!chatId) chatId = db.createChat(req.ws);
  running.add(req.ws);
  const jobId = crypto.randomBytes(12).toString('hex');
  const job = { ws: req.ws, chat_id: chatId, stages: [], done: false, result: null, error: null, started: Date.now() };
  jobs.set(jobId, job); activeJob.set(req.ws, jobId);
  handleMessage(req.ws, text, Array.isArray(req.body.file_ids) ? req.body.file_ids : [], (s, d) => job.stages.push({ s, t: Date.now() - job.started, ...(d ? { d } : {}) }), chatId)
    .then((r) => { job.result = r; })
    .catch((e) => { console.error(e); job.error = `Unexpected server error: ${e.message}`; })
    .finally(() => { job.done = true; running.delete(req.ws); if (activeJob.get(req.ws) === jobId) activeJob.delete(req.ws); setTimeout(() => jobs.delete(jobId), 10 * 60 * 1000); });
  res.json({ job: jobId, chat_id: chatId });
});
app.get('/api/jobs/active', ws, (req, res) => { const id = activeJob.get(req.ws); const j = id && jobs.get(id); res.json(j && !j.done ? { job: id, chat_id: j.chat_id } : { job: null }); });
app.get('/api/jobs/:id', ws, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.ws !== req.ws) return res.status(404).json({ error: 'Job not found' });
  res.json({ done: j.done, chat_id: j.chat_id, stages: j.stages, elapsed: Date.now() - j.started, result: j.result, error: j.error });
});
app.post('/api/workspace/erase', ws, (req, res) => {
  if (running.has(req.ws)) return res.status(409).json({ error: 'Wait for the running analysis to finish.' });
  db.eraseWorkspace(req.ws); res.json({ ok: true });
});

app.get('/api/decisions', ws, (req, res) => {
  const outs = db.listOutcomes(req.ws);
  res.json({ decisions: db.listDecisions(req.ws).map((d) => ({ ...d, outcomes: outs.filter((o) => o.decision_id === d.id).length, hits: outs.filter((o) => o.decision_id === d.id && o.comparison && o.comparison.hit).length })) });
});

function fullDecision(wsId, id) {
  const d = db.getDecision(wsId, id);
  if (!d) return null;
  const outcomes = db.outcomesFor(wsId, id);
  const events = db.eventsFor(wsId, id);
  return { d, outcomes, events };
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
  const { d, outcomes, events } = r;
  res.json({ decision: { ...d, summary: summarise(d) }, outcomes, events, graph: buildGraph(d, outcomes) });
});

app.get('/api/decisions/:id/trace.json', ws, (req, res) => {
  const r = fullDecision(req.ws, req.params.id);
  if (!r) return res.status(404).json({ error: 'Decision not found' });
  res.setHeader('Content-Disposition', `attachment; filename="decision-D${r.d.seq}-trace.json"`);
  res.json(buildTrace(r.d, r.outcomes, r.events));
});

app.get('/api/decisions/:id/report.md', ws, (req, res) => {
  const r = fullDecision(req.ws, req.params.id);
  if (!r) return res.status(404).json({ error: 'Decision not found' });
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="decision-D${r.d.seq}-audit.md"`);
  res.send(markdownReport(r.d, r.outcomes));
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
app.use(express.static(pub, { index: 'index.html' }));

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, '0.0.0.0', () => console.log(`listening on ${PORT}`));
