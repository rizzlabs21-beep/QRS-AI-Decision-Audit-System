// File extraction. Every extracted value keeps a locator back to the original file
// (sheet + cell for tabular data, page + line for PDFs, line for text documents).
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const Papa = require('papaparse');

let pdfjsPromise = null;
function pdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

// ---------- number helpers ----------
function parseNumber(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  let s = String(raw).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/^[A-Z]{3}\s*/, '').replace(/[$€£¥₹]/g, '').replace(/,/g, '').replace(/\s/g, '');
  if (s.endsWith('%')) s = s.slice(0, -1);
  if (/^[-−–]/.test(s)) { neg = !neg; s = s.slice(1); }
  if (!/^\d*\.?\d+(e[+-]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

// All numeric tokens within a line of text.
function numbersInText(text) {
  const out = [];
  const re = /\(?[-−–]?[$€£¥₹]?\s?\d[\d,]*(?:\.\d+)?%?\)?/g;
  let m;
  while ((m = re.exec(text))) {
    const tok = m[0].trim();
    // skip things that look like years used as labels only when followed by nothing numeric? keep all; matching is exact anyway
    let t2 = tok;
    if (t2.startsWith('(') && !t2.endsWith(')')) t2 = t2.slice(1);
    else if (t2.endsWith(')') && !t2.startsWith('(')) t2 = t2.slice(0, -1);
    const v = parseNumber(t2);
    if (v !== null) out.push({ raw: tok, value: v, index: m.index + (m[0].length - m[0].trimStart().length) });
  }
  return out;
}

function colLetter(i) {
  let s = '';
  i += 1;
  while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); }
  return s;
}
function colIndex(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// ---------- tabular ----------
function sheetFromRows(name, rows, formulas = {}) {
  const nrows = rows.length;
  const ncols = rows.reduce((m, r) => Math.max(m, r.length), 0);
  return { name, rows, nrows, ncols, formulas };
}

function parseCSV(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const res = Papa.parse(text, { skipEmptyLines: false });
  const issues = [];
  if (res.errors && res.errors.length) {
    issues.push(...res.errors.slice(0, 5).map((e) => `CSV parse issue at row ${e.row + 1}: ${e.message}`));
  }
  let rows = res.data.map((r) => r.map((c) => (typeof c === 'string' ? c.trim() : c)));
  while (rows.length && rows[rows.length - 1].every((c) => c === '' || c == null)) rows.pop();
  if (!rows.length) return { status: 'failed', issues: ['The CSV file is empty.'], sheets: [] };
  const widths = new Set(rows.map((r) => r.length));
  if (widths.size > 1) issues.push(`Rows have inconsistent column counts (${[...widths].join(', ')}). Some records may be malformed.`);
  return { status: issues.length ? 'partial' : 'ok', issues, sheets: [sheetFromRows('CSV', rows)] };
}

function parseWorkbook(buf) {
  let wb;
  try { wb = XLSX.read(buf, { type: 'buffer', cellFormula: true, cellDates: true }); } catch (e) {
    return { status: 'failed', issues: [`Spreadsheet could not be read: ${e.message}`], sheets: [] };
  }
  const issues = [];
  const sheets = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws['!ref']) { issues.push(`Sheet "${name}" is empty.`); continue; }
    const range = XLSX.utils.decode_range(ws['!ref']);
    const rows = [];
    const formulas = {};
    let missingCached = 0;
    const errorCells = [];
    for (let r = 0; r <= range.e.r; r++) {
      const row = [];
      for (let c = 0; c <= range.e.c; c++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        if (!cell) { row.push(''); continue; }
        if (cell.f) {
          formulas[addr] = cell.f;
          if (cell.v === undefined) missingCached++;
        }
        // an error such as #DIV/0! is stored as a numeric error code: it is not a figure and must not be read as one
        if (cell.t === 'e') { errorCells.push(`${addr} ${cell.w || '#ERROR'}`); row.push(''); continue; }
        let v = cell.v;
        if (v instanceof Date) v = v.toISOString().slice(0, 10);
        row.push(v === undefined ? '' : v);
      }
      rows.push(row);
    }
    if (errorCells.length) issues.push(`Sheet "${name}": ${errorCells.length} cell(s) hold spreadsheet errors and were read as empty (${errorCells.slice(0, 5).join(', ')}${errorCells.length > 5 ? '…' : ''}).`);
    if (missingCached) issues.push(`Sheet "${name}": ${missingCached} formula cell(s) have no saved value; those cells read as empty.`);
    sheets.push(sheetFromRows(name, rows, formulas));
  }
  if (!sheets.length) return { status: 'failed', issues: issues.length ? issues : ['The workbook has no readable sheets.'], sheets: [] };
  return { status: issues.length ? 'partial' : 'ok', issues, sheets };
}

// ---------- OCR (Python + Tesseract) for scanned PDFs and images ----------
const { execFile } = require('child_process');
function runOCR(filePath, kind) {
  return new Promise((resolve) => {
    execFile('python3', [path.join(__dirname, 'ocr.py'), filePath, kind], { timeout: 300000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return resolve({ error: err.killed ? 'Text recognition timed out.' : `Text recognition is unavailable: ${err.message.split('\n')[0]}` });
      try { resolve(JSON.parse(stdout)); } catch { resolve({ error: 'Text recognition returned unreadable output.' }); }
    });
  });
}
const OCR_LOW = 70;
function ocrResult(r, what) {
  if (r.error) return { status: 'failed', issues: [`${what} has no text layer and text recognition failed: ${r.error}`], pages: [] };
  const pages = (r.pages || []).map((p) => ({ n: p.n, lines: p.lines, conf: p.conf }));
  const withText = pages.filter((p) => p.lines.length).length;
  if (!withText) return { status: 'failed', issues: [`${what} contains no recognisable text, even after text recognition. Its contents cannot be read, so nothing was extracted.`], pages };
  const issues = [`Read by text recognition (${r.engine}); mean confidence ${r.mean_conf}%. Figures from scanned pages carry a small risk of misreading.`];
  const low = pages.flatMap((p) => p.conf.map((c, i) => ({ p: p.n, l: i + 1, c }))).filter((x) => x.c < OCR_LOW);
  if (low.length) issues.push(`${low.length} line(s) were recognised with low confidence (below ${OCR_LOW}%): ${low.slice(0, 6).map((x) => `p.${x.p} L${x.l}`).join(', ')}${low.length > 6 ? '…' : ''}.`);
  if (withText < pages.length) issues.push(`${pages.length - withText} page(s) had no recognisable text.`);
  return { status: low.length || withText < pages.length || r.mean_conf < OCR_LOW ? 'partial' : 'ok', issues, pages, ocr: { engine: r.engine, mean_conf: r.mean_conf } };
}

// ---------- PDF ----------
async function parsePDF(buf) {
  const lib = await pdfjs();
  let doc;
  try {
    doc = await lib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: false, verbosity: 0 }).promise;
  } catch (e) {
    const msg = /password/i.test(e.message) ? 'The PDF is password-protected.' : `The PDF could not be opened: ${e.message}`;
    return { status: 'failed', issues: [msg], pages: [] };
  }
  const pages = [];
  const issues = [];
  let emptyPages = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    const rowsByY = new Map();
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = Math.round(it.transform[5] / 2) * 2;
      if (!rowsByY.has(y)) rowsByY.set(y, []);
      rowsByY.get(y).push({ x: it.transform[4], s: it.str, w: it.width || 0 });
    }
    const ys = [...rowsByY.keys()].sort((a, b) => b - a);
    const lines = ys.map((y) => {
      const items = rowsByY.get(y).sort((a, b) => a.x - b.x);
      let out = '';
      let lastEnd = null;
      for (const it of items) {
        if (lastEnd !== null) out += it.x - lastEnd > 12 ? '  |  ' : (it.x - lastEnd > 1 ? ' ' : '');
        out += it.s;
        lastEnd = it.x + it.w;
      }
      return out.trim();
    }).filter(Boolean);
    if (!lines.length) emptyPages++;
    pages.push({ n, lines });
  }
  if (emptyPages === doc.numPages) {
    return { needsOCR: true, pages };
  }
  if (emptyPages) issues.push(`${emptyPages} of ${doc.numPages} page(s) have no readable text (possibly scanned images) and were not analysed.`);
  return { status: issues.length ? 'partial' : 'ok', issues, pages };
}

// ---------- text-like ----------
async function parseDocx(buf) {
  const mammoth = require('mammoth');
  try {
    const r = await mammoth.extractRawText({ buffer: buf });
    const lines = r.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return { status: 'failed', issues: ['The document contains no readable text.'], pages: [] };
    return { status: 'ok', issues: [], pages: [{ n: 1, lines }] };
  } catch (e) {
    return { status: 'failed', issues: [`The Word document could not be read: ${e.message}`], pages: [] };
  }
}

function parseText(buf) {
  const text = buf.toString('utf8');
  if (/\u0000/.test(text.slice(0, 2000))) return { status: 'failed', issues: ['The file appears to be binary, not text.'], pages: [] };
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  if (!lines.length) return { status: 'failed', issues: ['The file is empty.'], pages: [] };
  return { status: 'ok', issues: [], pages: [{ n: 1, lines }] };
}

// Independent Python validation of the original table file (see finproc.py); stored with the extract.
async function withValidation(result, filePath, originalName) {
  if (result.status === 'failed') return result;
  const v = await require('./verify').python(filePath, originalName);
  if (v) result.validation = v;
  return result;
}

async function parseFile(filePath, originalName) {
  const ext = path.extname(originalName).toLowerCase();
  const buf = fs.readFileSync(filePath);
  if (!buf.length) return { kind: 'unknown', status: 'failed', issues: ['The file is empty.'] };
  try {
    if (ext === '.csv' || ext === '.tsv') return withValidation({ kind: 'table', ...parseCSV(buf) }, filePath, originalName);
    if (['.xlsx', '.xlsm', '.xls', '.ods'].includes(ext)) return withValidation({ kind: 'table', ...parseWorkbook(buf) }, filePath, originalName);
    if (ext === '.pdf') {
      const r = await parsePDF(buf);
      if (r.needsOCR) return { kind: 'document', ...ocrResult(await runOCR(filePath, 'pdf'), 'The PDF') };
      return { kind: 'document', ...r };
    }
    if (['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp', '.bmp'].includes(ext)) return { kind: 'document', ...ocrResult(await runOCR(filePath, 'image'), 'The image') };
    if (ext === '.docx') return { kind: 'document', ...(await parseDocx(buf)) };
    if (['.txt', '.md', '.json'].includes(ext)) return { kind: 'document', ...parseText(buf) };
    return { kind: 'unknown', status: 'failed', issues: [`Unsupported file type "${ext || 'none'}". Supported: PDF (including scans), images of documents (PNG, JPG, TIFF), CSV, XLSX/XLS, DOCX, TXT.`] };
  } catch (e) {
    return { kind: 'unknown', status: 'failed', issues: [`Extraction failed: ${e.message}`] };
  }
}

// Counts written as words ("two large deposits"). Only standalone words: "one-time" is not a number.
const NUM_WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, dozen: 12 };
function wordNumbers(text) {
  const out = [];
  const re = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|dozen)\b(?!-)/gi;
  let m;
  while ((m = re.exec(String(text || '')))) { if (String(text)[m.index - 1] === '-') continue; out.push({ raw: m[0], value: NUM_WORDS[m[1].toLowerCase()], index: m.index, word: true }); }
  return out;
}

module.exports = { parseFile, parseNumber, numbersInText, wordNumbers, colLetter, colIndex, OCR_LOW };
