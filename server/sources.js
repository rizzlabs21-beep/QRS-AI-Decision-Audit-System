// Deterministic access to extracted source data by locator, plus integrity checks
// that run on every uploaded file without involving the AI model.
const { parseNumber, numbersInText, wordNumbers, colLetter, colIndex } = require('./parsers');
const ST = require('./statements');

function parseA1(ref) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  return { c: colIndex(m[1]), r: Number(m[2]) - 1 };
}

// "Sheet1!B5", "'P&L 2024'!B5", "B5", "Sheet1!B2:B40"
function parseCellLocator(loc) {
  if (!loc) return null;
  let s = String(loc).trim();
  let sheet = null;
  const bang = s.lastIndexOf('!');
  if (bang >= 0) { sheet = s.slice(0, bang).replace(/^'|'$/g, ''); s = s.slice(bang + 1); }
  const parts = s.split(':');
  const a = parseA1(parts[0]);
  if (!a) return null;
  const b = parts[1] ? parseA1(parts[1]) : a;
  if (!b) return null;
  return { sheet, r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r), c1: Math.min(a.c, b.c), c2: Math.max(a.c, b.c), single: !parts[1] };
}

function findSheet(file, name) {
  const sheets = file.extract.sheets || [];
  if (!name) return sheets[0] || null;
  return sheets.find((s) => s.name === name) || sheets.find((s) => s.name.toLowerCase() === String(name).toLowerCase()) || null;
}

function cellAddr(sheet, r, c) {
  const needsQuote = /[^A-Za-z0-9_]/.test(sheet.name);
  return `${needsQuote ? `'${sheet.name}'` : sheet.name}!${colLetter(c)}${r + 1}`;
}

function cellValue(sheet, r, c) {
  const row = sheet.rows[r];
  if (!row) return undefined;
  return row[c];
}

// Header label for a column (first non-numeric text in the top rows) and row label (first text cell in the row)
function columnHeader(sheet, c) {
  for (let r = 0; r < Math.min(5, sheet.nrows); r++) {
    const v = cellValue(sheet, r, c);
    if (v !== '' && v !== undefined && v !== null) return String(v);
  }
  return null;
}
function rowLabel(sheet, r) {
  const row = sheet.rows[r] || [];
  for (const v of row) if (typeof v === 'string' && v.trim() && parseNumber(v) === null) return v.trim();
  return null;
}

function matchesFilter(sheet, r, filter) {
  if (!filter) return true;
  let c = null;
  if (filter.column && /^[A-Za-z]{1,3}$/.test(filter.column)) c = colIndex(filter.column);
  else if (filter.column) {
    for (let cc = 0; cc < sheet.ncols; cc++) if (String(columnHeader(sheet, cc) || '').toLowerCase() === String(filter.column).toLowerCase()) { c = cc; break; }
  }
  if (c === null) return null; // unknown column
  const v = cellValue(sheet, r, c);
  const op = filter.op || '==';
  const nv = parseNumber(v), nf = parseNumber(filter.value);
  if (op === 'contains') return String(v).toLowerCase().includes(String(filter.value).toLowerCase());
  if (nv !== null && nf !== null) {
    return { '==': nv === nf, '!=': nv !== nf, '>': nv > nf, '<': nv < nf, '>=': nv >= nf, '<=': nv <= nf }[op];
  }
  const sv = String(v ?? '').trim().toLowerCase(), sf = String(filter.value ?? '').trim().toLowerCase();
  if (op === '!=') return sv !== sf;
  if (op === '>=' || op === '<=' || op === '>' || op === '<') {
    // lexical compare works for ISO dates
    return { '>': sv > sf, '<': sv < sf, '>=': sv >= sf, '<=': sv <= sf }[op];
  }
  return sv === sf;
}

// Resolve a tabular locator to a value. Returns { ok, value, cells, raw, note }
function resolveTable(file, locator, aggregate, filter) {
  const p = parseCellLocator(locator);
  if (!p) return { ok: false, reason: 'bad_locator', note: `Locator "${locator}" is not a valid cell or range reference.` };
  const sheet = findSheet(file, p.sheet);
  if (!sheet) return { ok: false, reason: 'not_found', note: `Sheet "${p.sheet}" does not exist in ${file.name}.` };
  if (p.r1 >= sheet.nrows || p.c1 >= sheet.ncols) return { ok: false, reason: 'not_found', note: `${locator} is outside the data in ${file.name}.` };
  const values = [];
  const cells = [];
  let nonNumeric = 0, filtered = 0, filterUnknown = false;
  for (let r = p.r1; r <= Math.min(p.r2, sheet.nrows - 1); r++) {
    const fm = matchesFilter(sheet, r, filter);
    if (fm === null) { filterUnknown = true; break; }
    if (!fm) { filtered++; continue; }
    for (let c = p.c1; c <= Math.min(p.c2, sheet.ncols - 1); c++) {
      const raw = cellValue(sheet, r, c);
      const n = parseNumber(raw);
      if (n === null) { if (raw !== '' && raw !== undefined) nonNumeric++; continue; }
      values.push(n);
      cells.push(cellAddr(sheet, r, c));
    }
  }
  if (filterUnknown) return { ok: false, reason: 'bad_locator', note: `Filter column "${filter.column}" was not found.` };
  const single = p.single && !aggregate;
  if (single) {
    const raw = cellValue(sheet, p.r1, p.c1);
    const n = parseNumber(raw);
    const addr = cellAddr(sheet, p.r1, p.c1);
    const ctx = { row_label: rowLabel(sheet, p.r1), column_header: columnHeader(sheet, p.c1), formula: sheet.formulas[`${colLetter(p.c1)}${p.r1 + 1}`] || null };
    if (n === null) return { ok: false, reason: raw === '' || raw === undefined ? 'empty' : 'non_numeric', raw, cells: [addr], context: ctx, note: `Cell ${addr} contains ${raw === '' || raw === undefined ? 'no value' : `"${raw}"`}, not a number.` };
    return { ok: true, value: n, raw, cells: [addr], context: ctx };
  }
  if (!values.length) return { ok: false, reason: 'empty', note: `No numeric values in ${locator}${filter ? ' after filtering' : ''}.` };
  const fn = (aggregate || 'sum').toLowerCase();
  let value;
  if (fn === 'sum') value = values.reduce((a, b) => a + b, 0);
  else if (fn === 'avg' || fn === 'mean' || fn === 'average') value = values.reduce((a, b) => a + b, 0) / values.length;
  else if (fn === 'count') value = values.length;
  else if (fn === 'min') value = Math.min(...values);
  else if (fn === 'max') value = Math.max(...values);
  else if (fn === 'first') value = values[0];
  else if (fn === 'last') value = values[values.length - 1];
  else if (fn === 'stdev') { const m = values.reduce((a, b) => a + b, 0) / values.length; value = Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, values.length - 1)); }
  else return { ok: false, reason: 'bad_locator', note: `Unknown aggregate "${aggregate}".` };
  const note = [`${fn} of ${values.length} numeric cell(s)`];
  if (nonNumeric) note.push(`${nonNumeric} non-numeric cell(s) ignored`);
  if (filter) note.push(`${filtered} row(s) excluded by filter`);
  return { ok: true, value, cells: cells.length > 12 ? [...cells.slice(0, 6), '…', ...cells.slice(-3)] : cells, cellCount: cells.length, note: note.join('; ') };
}

// ---------- document (PDF / text) ----------
function parsePageLocator(loc) {
  const s = String(loc || '');
  const page = /p(?:age|\.)?\s*(\d+)/i.exec(s);
  const line = /(?:line|l\.?)\s*(\d+)/i.exec(s);
  return { page: page ? Number(page[1]) : null, line: line ? Number(line[1]) : null };
}

function normalise(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9%.]+/g, ' ').trim(); }

function scaleHint(lines) {
  const t = lines.join(' ').toLowerCase();
  if (/in (us\$ |usd |\$ |€ |£ )?millions|\(\$?\s?m\)|\$m\b|in millions/.test(t)) return 1e6;
  if (/in (us\$ |usd |\$ |€ |£ )?thousands|\(\$?\s?000s?\)|\$000|’000|'000|in thousands/.test(t)) return 1e3;
  return ST.scaleOf(t);
}

// Locate a claimed number in a document. Strategy: page given? search that page; prefer line containing label.
function resolveDocument(file, locator, label, rawValue) {
  const pages = file.extract.pages || [];
  if (!pages.length) return { ok: false, reason: 'not_found', note: `${file.name} has no readable text.` };
  const { page, line } = parsePageLocator(locator);
  const target = parseNumber(rawValue) ?? ((w) => (w.length === 1 ? w[0].value : null))(wordNumbers(String(rawValue || '').trim()));
  const lab = normalise(label);
  const hits = [];
  const labelLines = [];
  for (const pg of pages) {
    pg.lines.forEach((text, i) => {
      const nums = numbersInText(text);
      const withWords = [...nums, ...wordNumbers(text)]; // a count written as a word can be cited, but never contradicts
      const nl = normalise(text);
      const hasLabel = lab && lab.length >= 3 && nl.includes(lab);
      if (hasLabel) labelLines.push({ page: pg.n, line: i + 1, text, nums });
      if (target !== null && withWords.some((x) => Math.abs(x.value - target) <= 1e-9 * Math.max(1, Math.abs(target)) || Math.abs(Math.abs(x.value) - Math.abs(target)) < 1e-9 && /\(/.test(x.raw))) {
        hits.push({ page: pg.n, line: i + 1, text, hasLabel });
      }
    });
  }
  const pageScale = page ? scaleHint((pages.find((p) => p.n === page) || { lines: [] }).lines) : scaleHint(pages.flatMap((p) => p.lines));
  const onPage = hits.filter((h) => !page || h.page === page);
  const best = onPage.find((h) => h.hasLabel) || (!lab ? onPage[0] : null) || hits.find((h) => h.hasLabel);
  if (best) {
    return {
      ok: true, value: target, page: best.page, line: best.line, text: best.text, scaleHint: pageScale,
      pageMatches: !page || best.page === page,
      note: best.page !== page && page ? `Found on page ${best.page}, not the cited page ${page}.` : null,
    };
  }
  // label present but number differs → source shows something else
  const labOnPage = labelLines.filter((l) => !page || l.page === page);
  // only a line that starts with the label (a statement row) can contradict the value; prose mentions cannot
  const cand = (labOnPage.length ? labOnPage : labelLines).filter((l) => l.nums.length && normalise(l.text).startsWith(lab));
  if (cand.length) {
    return { ok: false, reason: 'mismatch', page: cand[0].page, line: cand[0].line, text: cand[0].text, sourceNumbers: cand[0].nums.map((n) => n.value), scaleHint: pageScale,
      note: `The cited line reads "${cand[0].text}" — it does not contain ${rawValue}.` };
  }
  if (hits.length) {
    const h = hits[0];
    return { ok: true, weak: true, value: target, page: h.page, line: h.line, text: h.text, scaleHint: pageScale, pageMatches: !page || h.page === page,
      note: `The number appears on page ${h.page} but not next to the label "${label}".` };
  }
  return { ok: false, reason: 'not_found', note: `The value ${rawValue}${label ? ` ("${label}")` : ''} was not found anywhere in ${file.name}.` };
}

// ---------- integrity checks (independent of the model) ----------
const TOTAL_RE = /^(total|subtotal|sub-total)\b|\btotal$/i;
function isYearLike(n) { return Number.isInteger(n) && n >= 1900 && n <= 2100; }

function rowsForChecks(file) {
  const out = []; // { label, nums: Map(colKey -> {value, ref}), breakBefore }
  if (file.extract.sheets) {
    for (const sheet of file.extract.sheets) {
      const block = [];
      for (let r = 0; r < sheet.nrows; r++) {
        const row = sheet.rows[r];
        const label = rowLabel(sheet, r);
        const nums = new Map();
        row.forEach((v, c) => {
          const n = parseNumber(v);
          if (n !== null && !(typeof v === 'string' && v.trim() === label)) nums.set(c, { value: n, ref: cellAddr(sheet, r, c) });
        });
        const empty = row.every((v) => v === '' || v === null || v === undefined);
        const yearHeader = nums.size > 0 && [...nums.values()].every((x) => isYearLike(x.value)) && (!label || /fy|year|period|quarter|month/i.test(label));
        block.push({ label, nums: yearHeader ? new Map() : nums, isBreak: empty, isHeader: !empty && (yearHeader || nums.size === 0), sheet: sheet.name });
      }
      out.push(block);
    }
  }
  if (file.extract.pages) {
    for (const pg of file.extract.pages) {
      const block = [];
      pg.lines.forEach((text, i) => {
        const nums = numbersInText(text);
        const firstIdx = nums.length ? nums[0].index : text.length;
        const label = text.slice(0, firstIdx).replace(/[|:]+/g, ' ').trim() || null;
        const m = new Map();
        // right-align columns: last number is column -1, etc.
        const yearish = (n) => isYearLike(n.value) && !/[,.$]/.test(n.raw);
        const valid = nums.every(yearish) ? [] : nums.filter((n, k) => !(yearish(n) && k === 0 && /\b(fy|q[1-4]|year|quarter|ended|month)\b/i.test(text.slice(0, n.index + 6))));
        valid.forEach((n, k) => m.set(k - valid.length, { value: n.value, ref: `p.${pg.n} line ${i + 1}` }));
        const allYears = nums.length > 0 && valid.length === 0;
        block.push({ label, nums: m, isBreak: false, isHeader: allYears || m.size === 0, sheet: `page ${pg.n}` });
      });
      out.push(block);
    }
  }
  return out;
}

function closeEnough(a, b, n) {
  const tol = Math.max(0.011, 0.5 * Math.max(1, n - 1) * (Number.isInteger(a) && Number.isInteger(b) ? 1 : 0.02), Math.abs(b) * 1e-6);
  return Math.abs(a - b) <= tol;
}

function totalChecks(file) {
  const findings = [];
  for (const block of rowsForChecks(file)) {
    let comps = [];
    for (const row of block) {
      if (row.isBreak || (row.isHeader && !TOTAL_RE.test(row.label || ''))) { comps = []; continue; }
      if (row.label && TOTAL_RE.test(row.label) && row.nums.size) {
        for (const [col, cell] of row.nums) {
          const parts = comps.filter((c) => c.nums.has(col));
          if (parts.length < 2) continue;
          const sum = parts.reduce((s, p) => s + p.nums.get(col).value, 0);
          const ok = closeEnough(sum, cell.value, parts.length);
          findings.push({
            check: 'total_sum', ok, ref: cell.ref, label: row.label,
            stated: cell.value, recomputed: Math.round(sum * 1e6) / 1e6,
            components: parts.map((p) => ({ label: p.label, value: p.nums.get(col).value, ref: p.nums.get(col).ref })),
            message: ok ? `${row.label} (${cell.ref}) equals the sum of its ${parts.length} components.`
              : `${row.label} at ${cell.ref} is stated as ${fmt(cell.value)} but its ${parts.length} components sum to ${fmt(sum)} (difference ${fmt(cell.value - sum)}).`,
          });
        }
        comps = [row];
        continue;
      }
      if (row.nums.size) comps.push(row);
    }
  }
  return findings;
}

const IDENTITIES = [
  { name: 'Gross profit = Revenue − Cost of sales', result: /^gross (profit|margin)$/i, plus: [/^(total )?(net )?(revenue|revenues|sales|net sales|turnover)$/i], minus: [/^(total )?cost of (goods sold|sales|revenue|revenues)$|^cogs$/i] },
  { name: 'Total assets = Total liabilities + Total equity', result: /^total assets$/i, plus: [/^total liabilities$/i, /^total (shareholders'?|stockholders'?|owners'?)?\s?equity$/i], minus: [] },
  { name: 'Total liabilities and equity = Total assets', result: /^total liabilities and (shareholders'?|stockholders'?)?\s?equity$/i, plus: [/^total assets$/i], minus: [] },
  { name: 'Net income = Income before tax − Income tax', result: /^net (income|profit|earnings)$/i, plus: [/^(income|profit|earnings) before (income )?tax(es)?$/i], minus: [/^(income )?tax(es)?( expense)?$|^provision for income taxes$/i] },
  { name: 'Closing balance = Opening balance + Deposits − Withdrawals', result: /^closing balance$|^ending balance$/i, plus: [/^opening balance$|^beginning balance$/i, /^total (deposits|credits)$/i], minus: [/^total (withdrawals|debits)$/i] },
  { name: 'Operating income = Gross profit − Operating expenses', result: /^operating (income|profit)$/i, plus: [/^gross profit$/i], minus: [/^total operating expenses$/i] },
];

function identityChecks(file) {
  const findings = [];
  for (const block of rowsForChecks(file)) {
    const byLabel = (re) => block.find((r) => r.label && re.test(r.label.replace(/\s+/g, ' ').trim()) && r.nums.size);
    for (const id of IDENTITIES) {
      const res = byLabel(id.result);
      if (!res) continue;
      const plus = id.plus.map(byLabel), minus = id.minus.map(byLabel);
      if (plus.some((x) => !x) || minus.some((x) => !x)) continue;
      for (const [col, cell] of res.nums) {
        if (plus.some((p) => !p.nums.has(col)) || minus.some((m) => !m.nums.has(col))) continue;
        const v = plus.reduce((s, p) => s + p.nums.get(col).value, 0) - minus.reduce((s, m) => s + Math.abs(m.nums.get(col).value), 0);
        const ok = closeEnough(v, cell.value, plus.length + minus.length);
        findings.push({
          check: 'identity', ok, ref: cell.ref, label: id.name, stated: cell.value, recomputed: v,
          components: [...plus, ...minus].map((p) => ({ label: p.label, value: p.nums.get(col).value, ref: p.nums.get(col).ref })),
          message: ok ? `${id.name} holds at ${cell.ref}.` : `${id.name} fails at ${cell.ref}: stated ${fmt(cell.value)}, components give ${fmt(v)} (difference ${fmt(cell.value - v)}).`,
        });
      }
    }
  }
  return findings;
}

// Record-level checks for transaction-style tables (expense records, trading histories)
function recordChecks(file) {
  const findings = [];
  for (const sheet of file.extract.sheets || []) {
    if (sheet.nrows < 6) continue;
    const header = sheet.rows[0].map((h) => String(h || '').trim());
    if (header.filter(Boolean).length < 2 || header.some((h) => parseNumber(h) !== null && h !== '')) continue;
    const data = sheet.rows.slice(1).map((r, i) => ({ r: i + 1, row: r })).filter((x) => x.row.some((v) => v !== '' && v != null));
    if (data.length < 5) continue;
    // duplicates
    const seen = new Map();
    const dups = [];
    for (const d of data) {
      const key = JSON.stringify(d.row);
      if (seen.has(key)) dups.push([seen.get(key), d.r]); else seen.set(key, d.r);
    }
    if (dups.length) findings.push({ check: 'duplicates', ok: false, ref: `${sheet.name}`, message: `${dups.length} exact duplicate record(s) in ${sheet.name}: ${dups.slice(0, 5).map(([a, b]) => `row ${b + 1} repeats row ${a + 1}`).join('; ')}${dups.length > 5 ? '…' : ''}.`, rows: dups.map((d) => d[1] + 1) });
    // numeric columns: missing/non-numeric, outliers
    header.forEach((h, c) => {
      const vals = data.map((d) => ({ r: d.r, raw: d.row[c], n: parseNumber(d.row[c]) }));
      const numeric = vals.filter((v) => v.n !== null);
      if (numeric.length < data.length * 0.6) return;
      // a row with only a label (a section heading such as "Operating expenses") is not a record with a gap
      // so is a second header row above the first figures (e.g. "Line Item | Amount" under a title row)
      const firstData = data.findIndex((d) => d.row.some((v) => parseNumber(v) !== null));
      const heading = new Set(data.filter((d, i) => d.row.filter((v) => v !== '' && v != null).length <= 1 || (i < firstData && d.row.every((v) => v === '' || v == null || (typeof v === 'string' && parseNumber(v) === null)))).map((d) => d.r));
      const missing = vals.filter((v) => v.n === null && !heading.has(v.r));
      if (missing.length) findings.push({ check: 'missing_values', ok: false, ref: `${sheet.name}!${colLetter(c)}`, message: `Column "${h}" has ${missing.length} missing or non-numeric value(s) (rows ${missing.slice(0, 6).map((m) => m.r + 1).join(', ')}${missing.length > 6 ? '…' : ''}).`, rows: missing.map((m) => m.r + 1) });
      if (numeric.length >= 8) {
        const sorted = numeric.map((v) => v.n).sort((a, b) => a - b);
        const med = sorted[Math.floor(sorted.length / 2)];
        const mad = sorted.map((x) => Math.abs(x - med)).sort((a, b) => a - b)[Math.floor(sorted.length / 2)] || 0;
        if (mad > 0) {
          const outs = numeric.filter((v) => Math.abs(v.n - med) / (1.4826 * mad) > 6);
          if (outs.length && outs.length <= Math.max(3, numeric.length * 0.05)) findings.push({ check: 'outliers', ok: false, severity: 'info', ref: `${sheet.name}!${colLetter(c)}`, message: `Column "${h}" has ${outs.length} extreme value(s) far from the typical range (median ${fmt(med)}): ${outs.slice(0, 4).map((o) => `${colLetter(c)}${o.r + 1} = ${fmt(o.n)}`).join(', ')}.`, rows: outs.map((o) => o.r + 1) });
        }
      }
    });
    // quantity × price = amount
    const find = (re) => header.findIndex((h) => re.test(h));
    const q = find(/^(qty|quantity|shares|units|volume)$/i), p = find(/^(price|unit price|fill price|avg price)$/i), a = find(/^(amount|value|total|notional|gross amount|proceeds)$/i);
    if (q >= 0 && p >= 0 && a >= 0) {
      const bad = [];
      let checked = 0;
      for (const d of data) {
        const qv = parseNumber(d.row[q]), pv = parseNumber(d.row[p]), av = parseNumber(d.row[a]);
        if (qv === null || pv === null || av === null) continue;
        checked++;
        if (Math.abs(Math.abs(qv * pv) - Math.abs(av)) > Math.max(0.011, Math.abs(av) * 0.0005)) bad.push({ r: d.r + 1, expected: qv * pv, stated: av });
      }
      findings.push({ check: 'qty_price_amount', ok: bad.length === 0, ref: `${sheet.name}`, message: bad.length ? `${bad.length} of ${checked} record(s) where ${header[q]} × ${header[p]} ≠ ${header[a]}: ${bad.slice(0, 4).map((b) => `row ${b.r} states ${fmt(b.stated)}, expected ${fmt(b.expected)}`).join('; ')}.` : `${header[q]} × ${header[p]} = ${header[a]} holds for all ${checked} records.`, rows: bad.map((b) => b.r) });
    }
  }
  return findings;
}

// Statement transactions: each line's balance must equal the previous balance ± the line amount.
const DATE_START = /^(\d{1,2}[\/\-. ](\d{1,2}|[A-Za-z]{3})|\d{4}-\d{2}-\d{2}|[A-Za-z]{3}\s\d{1,2})\b/;
function runningBalanceChecks(file) {
  const findings = [];
  for (const pg of file.extract.pages || []) {
    let opening = null;
    const txs = [];
    pg.lines.forEach((text, i) => {
      const nums = numbersInText(text).filter((n) => /[.,]/.test(n.raw));
      if (/^(opening|beginning) balance/i.test(text) && nums.length) opening = nums[nums.length - 1].value;
      if (DATE_START.test(text) && nums.length >= 2) txs.push({ line: i + 1, amount: Math.abs(nums[nums.length - 2].value), balance: nums[nums.length - 1].value, text });
    });
    if (txs.length < 3) continue;
    let prev = opening, checked = 0;
    const bad = [];
    for (const t of txs) {
      if (prev !== null) {
        checked++;
        const ok = Math.abs(prev + t.amount - t.balance) < 0.011 || Math.abs(prev - t.amount - t.balance) < 0.011;
        if (!ok) bad.push({ ...t, expectedFrom: prev });
      }
      prev = t.balance;
    }
    if (!checked) continue;
    findings.push({
      check: 'running_balance', ok: bad.length === 0, ref: bad.length ? `p.${pg.n} line ${bad[0].line}` : `p.${pg.n}`,
      message: bad.length ? `Running balance breaks on page ${pg.n}: ${bad.slice(0, 3).map((b) => `line ${b.line} shows balance ${fmt(b.balance)}, but ${fmt(b.expectedFrom)} ± ${fmt(b.amount)} cannot give that`).join('; ')}.` : `Running balance on page ${pg.n} is consistent across all ${checked} transactions${opening !== null ? ', starting from the opening balance' : ''}.`,
    });
  }
  return findings;
}

function fmt(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return String(n);
  const abs = Math.abs(n);
  const d = abs >= 1000 ? 0 : abs >= 1 ? 2 : 4;
  return n.toLocaleString('en-US', { maximumFractionDigits: d });
}

function integrityChecks(file) {
  if (!file.extract || file.status === 'failed') return [];
  try {
    const base = ST.linkDerived([...ST.totalChecks(file), ...ST.identityChecks(file), ...recordChecks(file), ...runningBalanceChecks(file)]);
    return [...base, ...independentChecks(file, base)];
  } catch (e) {
    return [{ check: 'error', ok: false, message: `Integrity checks could not run: ${e.message}`, error: true }];
  }
}

// Python value validation and Rust exact re-checks (verify.js). They add what the checks above
// cannot see and confirm what they computed; nothing they report is merged silently.
function independentChecks(file, base) {
  const V = require('./verify');
  const out = [];
  try {
    const py = V.pythonChecks(file, base);
    const rs = V.rustStatementChecks(file, [...base, ...py], ST.blocks(file));
    // a reconciliation that fails only because of an already reported wrong total is the same problem
    ST.linkDerived([...base.filter((c) => c.check === 'total_sum'), ...rs.checks]);
    out.push(...py, ...rs.checks);
    const v = file.extract.validation;
    if (rs.summary && rs.summary.available) {
      const s = rs.summary;
      out.push({ check: 'cross_check', engine: 'rust', ok: s.totals_disagreeing_with_js === 0 && s.python_formulas_disagreeing === 0, severity: 'info',
        message: `Independent exact-decimal re-check: ${s.totals_checked} total(s) re-added, ${s.reconciliations_checked} balance-sheet/cash-flow reconciliation(s), ${s.python_formulas_checked} formula result(s) and transaction sum(s) and ${s.margins_compared} margin(s) compared with the Python validator; ${s.totals_disagreeing_with_js + s.python_formulas_disagreeing} disagreement(s).` });
    } else if (rs.summary) out.push({ check: 'cross_check', engine: 'rust', ok: false, severity: 'info', message: `Independent exact re-check did not run: ${rs.summary.reason}.` });
    if (v && !v.available) out.push({ check: 'cross_check', engine: 'python', ok: false, severity: 'info', message: `Python value validation did not run: ${v.reason}.` });
  } catch (e) {
    out.push({ check: 'cross_check', ok: false, severity: 'info', message: `Independent checks could not run: ${e.message}` });
  }
  return out;
}

// ---------- compact view of a file for the model prompt ----------
function columnProfile(sheet) {
  const header = sheet.rows[0] || [];
  const prof = [];
  for (let c = 0; c < sheet.ncols; c++) {
    const vals = sheet.rows.slice(1).map((r) => parseNumber(r[c])).filter((v) => v !== null);
    if (vals.length < 3) {
      const cats = new Set(sheet.rows.slice(1).map((r) => r[c]).filter((v) => v !== '' && v != null));
      if (cats.size > 0 && cats.size <= 15 && sheet.nrows > 10) prof.push(`${colLetter(c)} "${header[c]}": categories ${[...cats].slice(0, 15).join(', ')}`);
      continue;
    }
    const sum = vals.reduce((a, b) => a + b, 0);
    prof.push(`${colLetter(c)} "${header[c]}": ${vals.length} numbers, sum ${fmt(sum)}, min ${fmt(Math.min(...vals))}, max ${fmt(Math.max(...vals))}`);
  }
  return prof;
}

function fileForPrompt(file, budget = 60000) {
  const lines = [`### FILE ${file.id}: "${file.name}" (status: ${file.status})`];
  if (file.issues && file.issues.length) lines.push(`Extraction issues: ${file.issues.join(' | ')}`);
  if (file.status === 'failed') { lines.push('No content could be extracted. Do not infer its contents.'); return lines.join('\n'); }
  for (const sheet of file.extract.sheets || []) {
    lines.push(`Sheet "${sheet.name}" (${sheet.nrows} rows × ${sheet.ncols} cols). Cells shown as A1 references.`);
    const maxRows = sheet.nrows > 120 ? 40 : sheet.nrows;
    for (let r = 0; r < Math.min(maxRows, sheet.nrows); r++) {
      const cells = sheet.rows[r].map((v, c) => (v === '' || v == null ? null : `${colLetter(c)}${r + 1}=${typeof v === 'string' ? JSON.stringify(v) : v}`)).filter(Boolean);
      if (cells.length) lines.push(cells.join(' '));
    }
    if (sheet.nrows > maxRows) {
      lines.push(`… ${sheet.nrows - maxRows} more rows not shown (rows ${maxRows + 1}–${sheet.nrows}). Use range locators with an aggregate (and optional filter) to reference them; the audit computes those directly from the file.`);
      lines.push(`Column profile computed by code: ${columnProfile(sheet).join(' ; ')}`);
    }
  }
  if (file.extract.ocr) lines.push(`This document was read by text recognition (mean confidence ${file.extract.ocr.mean_conf}%). Lines marked [low confidence] may be misread.`);
  for (const pg of file.extract.pages || []) {
    lines.push(`--- page ${pg.n} ---`);
    pg.lines.forEach((t, i) => lines.push(`L${i + 1}: ${t}${pg.conf && pg.conf[i] < 70 ? ' [low confidence]' : ''}`));
  }
  let text = lines.join('\n');
  if (text.length > budget) text = text.slice(0, budget) + `\n[TRUNCATED: file content beyond this point was not shown to the analyst model]`;
  return text;
}

module.exports = { resolveTable, resolveDocument, integrityChecks, fileForPrompt, parseCellLocator, fmt, normalise, scaleHint };
