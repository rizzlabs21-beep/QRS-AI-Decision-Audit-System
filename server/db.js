// Persistence. Decisions and audits are append-only: rows in `decisions` are never updated.
// Later corrections, outcomes and supersessions are recorded as separate rows that reference them.
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true, mode: 0o700 });

const db = new DatabaseSync(path.join(DATA_DIR, 'engine.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER, path TEXT,
  kind TEXT, status TEXT, issues TEXT, extract TEXT, checks TEXT, sha256 TEXT, created_at TEXT, deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, meta TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, seq INTEGER, created_at TEXT, question TEXT, category TEXT,
  conclusion TEXT, verdict TEXT, evidence_level TEXT, model TEXT, supersedes TEXT,
  analysis TEXT, audit TEXT, confidence TEXT, trace TEXT, message_id TEXT
);
CREATE TABLE IF NOT EXISTS outcomes (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, decision_id TEXT NOT NULL, prediction_id TEXT NOT NULL,
  category TEXT, actual REAL, unit TEXT, verification TEXT, evidence TEXT, comparison TEXT, created_at TEXT, message_id TEXT
);
CREATE TABLE IF NOT EXISTS reliability_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, created_at TEXT, outcome_id TEXT, category TEXT, stats TEXT
);
CREATE TABLE IF NOT EXISTS decision_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, decision_id TEXT NOT NULL, type TEXT, payload TEXT, created_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_files_ws ON files(workspace_id);
CREATE INDEX IF NOT EXISTS ix_msg_ws ON messages(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS ix_dec_ws ON decisions(workspace_id, seq);
CREATE INDEX IF NOT EXISTS ix_out_ws ON outcomes(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_chats_ws ON chats(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS decision_outcomes (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, decision_id TEXT NOT NULL, category TEXT, actual TEXT, note TEXT,
  comparison TEXT, supersedes TEXT, created_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_dout_ws ON decision_outcomes(workspace_id, created_at);
`);
// Conversations: every message and decision belongs to exactly one chat.
for (const t of ['messages', 'decisions']) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols.includes('chat_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN chat_id TEXT`);
}
db.exec('CREATE INDEX IF NOT EXISTS ix_msg_chat ON messages(workspace_id, chat_id, created_at)');
// Records created before chats existed are grouped into one "earlier conversation" per workspace.
{
  const orphanWs = db.prepare(`SELECT workspace_id AS ws, MIN(created_at) AS t FROM (SELECT workspace_id, created_at FROM messages WHERE chat_id IS NULL UNION ALL SELECT workspace_id, created_at FROM decisions WHERE chat_id IS NULL) GROUP BY workspace_id`).all();
  for (const { ws, t } of orphanWs) {
    const cid = `chat_${require('crypto').randomBytes(6).toString('hex')}`;
    db.prepare('INSERT INTO chats (id, workspace_id, created_at) VALUES (?,?,?)').run(cid, ws, t || new Date().toISOString());
    db.prepare('UPDATE messages SET chat_id = ? WHERE workspace_id = ? AND chat_id IS NULL').run(cid, ws);
    db.prepare('UPDATE decisions SET chat_id = ? WHERE workspace_id = ? AND chat_id IS NULL').run(cid, ws);
  }
}

const J = (s) => (s == null ? null : JSON.parse(s));
const S = (o) => (o == null ? null : JSON.stringify(o));
const now = () => new Date().toISOString();

const q = {
  insertFile: db.prepare(`INSERT INTO files (id, workspace_id, name, size, path, kind, status, issues, extract, checks, sha256, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`),
  listFiles: db.prepare(`SELECT id, name, size, kind, status, issues, checks, created_at, json_extract(extract, '$.ocr') AS ocr FROM files WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY created_at`),
  getFile: db.prepare(`SELECT * FROM files WHERE workspace_id = ? AND id = ?`),
  deleteFile: db.prepare(`UPDATE files SET deleted_at = ?, extract = NULL, path = NULL WHERE workspace_id = ? AND id = ?`),
  insertMsg: db.prepare(`INSERT INTO messages (id, workspace_id, role, content, meta, created_at, chat_id) VALUES (?,?,?,?,?,?,?)`),
  listMsgs: db.prepare(`SELECT * FROM messages WHERE workspace_id = ? AND chat_id = ? ORDER BY created_at, rowid`),
  insertChat: db.prepare(`INSERT INTO chats (id, workspace_id, created_at) VALUES (?,?,?)`),
  getChat: db.prepare(`SELECT * FROM chats WHERE workspace_id = ? AND id = ?`),
  listChats: db.prepare(`SELECT c.id, c.created_at,
      (SELECT content FROM messages m WHERE m.workspace_id = c.workspace_id AND m.chat_id = c.id AND m.role = 'user' ORDER BY created_at, rowid LIMIT 1) AS title,
      (SELECT COUNT(*) FROM messages m WHERE m.workspace_id = c.workspace_id AND m.chat_id = c.id) AS messages,
      (SELECT MAX(created_at) FROM messages m WHERE m.workspace_id = c.workspace_id AND m.chat_id = c.id) AS updated_at
    FROM chats c WHERE c.workspace_id = ? ORDER BY COALESCE(updated_at, c.created_at) DESC`),
  insertDecision: db.prepare(`INSERT INTO decisions (id, workspace_id, seq, created_at, question, category, conclusion, verdict, evidence_level, model, supersedes, analysis, audit, confidence, trace, message_id, chat_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
  nextSeq: db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM decisions WHERE workspace_id = ?`),
  listDecisions: db.prepare(`SELECT id, seq, chat_id, created_at, question, category, conclusion, verdict, evidence_level, supersedes, json_extract(trace, '$.inputs.files') AS input_files FROM decisions WHERE workspace_id = ? ORDER BY seq DESC`),
  getDecision: db.prepare(`SELECT * FROM decisions WHERE workspace_id = ? AND id = ?`),
  allDecisionsFull: db.prepare(`SELECT * FROM decisions WHERE workspace_id = ? ORDER BY seq`),
  insertOutcome: db.prepare(`INSERT INTO outcomes (id, workspace_id, decision_id, prediction_id, category, actual, unit, verification, evidence, comparison, created_at, message_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`),
  listOutcomes: db.prepare(`SELECT * FROM outcomes WHERE workspace_id = ? ORDER BY created_at, rowid`),
  outcomesFor: db.prepare(`SELECT * FROM outcomes WHERE workspace_id = ? AND decision_id = ? ORDER BY created_at, rowid`),
  insertSnap: db.prepare(`INSERT INTO reliability_snapshots (workspace_id, created_at, outcome_id, category, stats) VALUES (?,?,?,?,?)`),
  listSnaps: db.prepare(`SELECT * FROM reliability_snapshots WHERE workspace_id = ? ORDER BY id`),
  insertEvent: db.prepare(`INSERT INTO decision_events (workspace_id, decision_id, type, payload, created_at) VALUES (?,?,?,?,?)`),
  eventsFor: db.prepare(`SELECT * FROM decision_events WHERE workspace_id = ? AND decision_id = ? ORDER BY id`),
  clearWs: [
    db.prepare(`DELETE FROM messages WHERE workspace_id = ? AND chat_id = ?`),
  ],
};

function hydrateFile(r) {
  if (!r) return null;
  return { ...r, issues: J(r.issues) || [], extract: J(r.extract), checks: J(r.checks) || [] };
}
function hydrateDecision(r) {
  if (!r) return null;
  return { ...r, analysis: J(r.analysis), audit: J(r.audit), confidence: J(r.confidence), trace: J(r.trace) };
}
function hydrateOutcome(r) {
  if (!r) return null;
  return { ...r, evidence: J(r.evidence), comparison: J(r.comparison) };
}

module.exports = {
  DATA_DIR, now,
  addFile(f) { q.insertFile.run(f.id, f.workspace_id, f.name, f.size, f.path, f.kind, f.status, S(f.issues), S(f.extract), S(f.checks), f.sha256, now()); },
  listFiles(ws) { return q.listFiles.all(ws).map((r) => ({ ...r, issues: J(r.issues) || [], checks: J(r.checks) || [], ocr: J(r.ocr) })); },
  getFile(ws, id) { return hydrateFile(q.getFile.get(ws, id)); },
  // Re-run the deterministic file checks on every stored file (used when the check rules change).
  recheckAllFiles(fn) {
    const rows = db.prepare('SELECT * FROM files WHERE deleted_at IS NULL AND extract IS NOT NULL').all();
    const up = db.prepare('UPDATE files SET checks = ? WHERE id = ?');
    let n = 0;
    for (const r of rows) { const f = hydrateFile(r); if (f.status === 'failed') continue; try { up.run(S(fn(f)), f.id); n++; } catch (e) { console.error('recheck', f.id, e.message); } }
    return n;
  },
  // table files stored without the Python validation result (and whose original file still exists)
  filesNeedingValidation() {
    return db.prepare("SELECT id, name, path FROM files WHERE deleted_at IS NULL AND extract IS NOT NULL AND status != 'failed' AND json_type(extract, '$.validation') IS NULL").all()
      .filter((r) => r.path && fs.existsSync(r.path) && /\.(xlsx|xlsm|csv|tsv)$/i.test(r.name));
  },
  setFileValidation(id, validation, checksFn) {
    const r = db.prepare('SELECT * FROM files WHERE id = ?').get(id);
    if (!r) return;
    const f = hydrateFile(r);
    f.extract.validation = validation;
    db.prepare('UPDATE files SET extract = ?, checks = ? WHERE id = ?').run(S(f.extract), S(checksFn(f)), id);
  },
  activeFiles(ws) { return q.listFiles.all(ws).map((r) => hydrateFile(q.getFile.get(ws, r.id))); },
  deleteFile(ws, id) {
    const f = q.getFile.get(ws, id);
    if (f && f.path) { try { fs.unlinkSync(f.path); } catch {} }
    q.deleteFile.run(now(), ws, id);
  },
  addMessage(m) { q.insertMsg.run(m.id, m.workspace_id, m.role, m.content, S(m.meta), m.created_at || now(), m.chat_id); },
  // the newest message of each chat, when it is a question that never got an answer
  unansweredQuestions() {
    return db.prepare(`SELECT m.* FROM messages m WHERE m.role = 'user' AND m.chat_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.workspace_id = m.workspace_id AND n.chat_id = m.chat_id AND n.role = 'assistant' AND (n.created_at > m.created_at OR json_extract(n.meta, '$.retry.message_id') = m.id)) AND NOT EXISTS (SELECT 1 FROM messages u WHERE u.workspace_id = m.workspace_id AND u.chat_id = m.chat_id AND u.created_at > m.created_at)`).all().map((r) => ({ ...r, meta: J(r.meta) }));
  },
  listMessages(ws, chatId) { return q.listMsgs.all(ws, chatId).map((r) => ({ ...r, meta: J(r.meta) })); },
  createChat(ws) { const id = `chat_${require('crypto').randomBytes(6).toString('hex')}`; q.insertChat.run(id, ws, now()); return id; },
  getChat(ws, id) { return id ? q.getChat.get(ws, id) || null : null; },
  listChats(ws) { return q.listChats.all(ws); },
  nextSeq(ws) { return q.nextSeq.get(ws).n; },
  addDecision(d) {
    q.insertDecision.run(d.id, d.workspace_id, d.seq, d.created_at, d.question, d.category, d.conclusion, d.verdict, d.evidence_level, d.model, d.supersedes, S(d.analysis), S(d.audit), S(d.confidence), S(d.trace), d.message_id, d.chat_id);
  },
  listDecisions(ws) { return q.listDecisions.all(ws); },
  getDecision(ws, id) { return hydrateDecision(q.getDecision.get(ws, id)); },
  allDecisions(ws) { return q.allDecisionsFull.all(ws).map(hydrateDecision); },
  addOutcome(o) { q.insertOutcome.run(o.id, o.workspace_id, o.decision_id, o.prediction_id, o.category, o.actual, o.unit, o.verification, S(o.evidence), S(o.comparison), now(), o.message_id); },
  listOutcomes(ws) { return q.listOutcomes.all(ws).map(hydrateOutcome); },
  outcomesFor(ws, id) { return q.outcomesFor.all(ws, id).map(hydrateOutcome); },
  addSnapshot(ws, outcomeId, category, stats) { q.insertSnap.run(ws, now(), outcomeId, category, S(stats)); },
  listSnapshots(ws) { return q.listSnaps.all(ws).map((r) => ({ ...r, stats: J(r.stats) })); },
  addEvent(ws, decisionId, type, payload) { q.insertEvent.run(ws, decisionId, type, S(payload), now()); },
  eventsFor(ws, id) { return q.eventsFor.all(ws, id).map((r) => ({ ...r, payload: J(r.payload) })); },
  // append-only: a later report for the same decision replaces the earlier one in statistics; both are kept
  addDecisionOutcome(o) { db.prepare('INSERT INTO decision_outcomes (id, workspace_id, decision_id, category, actual, note, comparison, supersedes, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(o.id, o.workspace_id, o.decision_id, o.category, o.actual, o.note, S(o.comparison), o.supersedes, now()); },
  listDecisionOutcomes(ws) { return db.prepare('SELECT * FROM decision_outcomes WHERE workspace_id = ? ORDER BY created_at, rowid').all(ws).map((r) => ({ ...r, comparison: J(r.comparison) })); },
  decisionOutcomesFor(ws, id) { return db.prepare('SELECT * FROM decision_outcomes WHERE workspace_id = ? AND decision_id = ? ORDER BY created_at, rowid').all(ws, id).map((r) => ({ ...r, comparison: J(r.comparison) })); },
  clearChat(ws, chatId) { q.clearWs.forEach((s) => s.run(ws, chatId)); },
  // Remove one decision and everything that belongs only to it: its question/answer messages,
  // outcomes, events and reliability history. The reliability history is then rebuilt from the
  // remaining outcomes so statistics never include a deleted record.
  deleteDecision(ws, id, rebuild) {
    const d = q.getDecision.get(ws, id);
    if (!d) return false;
    db.exec('BEGIN');
    try {
      const outs = q.outcomesFor.all(ws, id).map((o) => o.id);
      for (const oid of outs) db.prepare('DELETE FROM reliability_snapshots WHERE workspace_id = ? AND outcome_id = ?').run(ws, oid);
      db.prepare('DELETE FROM outcomes WHERE workspace_id = ? AND decision_id = ?').run(ws, id);
      db.prepare('DELETE FROM decision_outcomes WHERE workspace_id = ? AND decision_id = ?').run(ws, id);
      db.prepare('DELETE FROM decision_events WHERE workspace_id = ? AND decision_id = ?').run(ws, id);
      db.prepare("DELETE FROM decision_events WHERE workspace_id = ? AND json_extract(payload, '$.decision_id') = ?").run(ws, id);
      db.prepare('UPDATE decisions SET supersedes = NULL WHERE workspace_id = ? AND supersedes = ?').run(ws, id);
      if (d.message_id) db.prepare('DELETE FROM messages WHERE workspace_id = ? AND id = ?').run(ws, d.message_id);
      db.prepare("DELETE FROM messages WHERE workspace_id = ? AND json_extract(meta, '$.decision.id') = ?").run(ws, id);
      db.prepare('DELETE FROM decisions WHERE workspace_id = ? AND id = ?').run(ws, id);
      if (rebuild) {
        db.prepare('DELETE FROM reliability_snapshots WHERE workspace_id = ?').run(ws);
        const all = q.listOutcomes.all(ws).map(hydrateOutcome);
        all.forEach((o, i) => { const upto = all.slice(0, i + 1); q.insertSnap.run(ws, o.created_at, o.id, o.category, S(rebuild(upto, o.category))); q.insertSnap.run(ws, o.created_at, o.id, 'all', S(rebuild(upto))); });
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return true;
  },
  eraseWorkspace(ws) {
    for (const f of q.listFiles.all(ws)) { const r = q.getFile.get(ws, f.id); if (r && r.path) { try { fs.unlinkSync(r.path); } catch {} } }
    for (const t of ['files', 'messages', 'decisions', 'outcomes', 'reliability_snapshots', 'decision_events', 'chats', 'decision_outcomes']) db.prepare(`DELETE FROM ${t} WHERE workspace_id = ?`).run(ws);
  },
};
