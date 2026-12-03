// Deterministic understanding of financial statement structure.
// Classifies line items by their labels, works out which rows belong to each total or subtotal,
// recomputes totals, accounting identities and margins, and compares line items across sources.
// All rules are generic (labels, layout, formulas); no company, figure or cell is special-cased.
const { parseNumber, numbersInText, colLetter, colIndex } = require('./parsers');

const norm = (s) => String(s || '').toLowerCase().replace(/[’']/g, "'").replace(/&/g, ' and ').replace(/[^a-z0-9%' ]+/g, ' ').replace(/\s+/g, ' ').trim();

// ---------- line-item classes ----------
// kind: 'leaf' (an input line), 'total' (sum of lines above), 'result' (computed by subtraction, never a sum component),
// 'ratio' (percentages, margins, per-share figures: never summed), 'header'.
const CLASSES = [
  ['ratio', 'ratio', /(%|\bmargin\b|\bratio\b|\bgrowth\b|\byoy\b|\bper share\b|\beps\b|\brate\b|\bpercent(age)?\b|\bdays\b|\btimes\b|\bx\b$)/],
  ['total_le', 'total', /^total liabilities and (shareholders' |stockholders' |owners' )?equity$/],
  ['total_assets', 'total', /^total assets$/],
  ['total_liabilities', 'total', /^total liabilities$/],
  ['total_equity', 'total', /^total (shareholders' |stockholders' |owners' )?equity$/],
  ['total_expenses', 'total', /^total (costs and expenses|expenses|costs|operating costs and expenses)$/],
  ['total_opex', 'total', /^(total operating expenses?|total opex|operating expenses total|total sg and a|total selling general and administrative( expenses)?)$/],
  ['revenue', 'leaf', /^(total )?(net )?(revenue|revenues|sales|turnover|net sales|sales revenue|operating revenue)s?$/],
  ['cogs', 'leaf', /^(total )?(cost of (goods sold|sales|revenue|revenues|services)|cogs|cost of goods)$/],
  ['gross_profit', 'result', /^gross (profit|loss|profit loss)$/],
  ['ebitda', 'result', /^(adjusted )?ebitda$/],
  ['operating_income', 'result', /^(operating (income|profit|loss|income loss|profit loss)|ebit|income from operations|profit from operations|operating result)$/],
  ['pretax_income', 'result', /^((income|profit|earnings|loss) before (income )?tax(es|ation)?|pre ?tax (income|profit)|ebt)$/],
  ['tax', 'leaf', /^((income )?tax(es)?( expense)?|provision for income taxes|taxation|income tax (expense|benefit)|tax charge)$/],
  ['net_income', 'result', /^(net (income|profit|earnings|loss|income loss)|profit for the (year|period)|net income attributable to .*)$/],
  ['interest_expense', 'leaf', /^(interest expense|finance costs?|interest paid|financial expenses?)$/],
  ['interest_income', 'leaf', /^(interest income|finance income|interest received)$/],
  ['other_net', 'leaf', /^(other (income|expense|expenses) ?(\(?(expense|income)\)?)?,? ?net|other income expense net|other non operating (income|expense)s?|non operating income expense)$/],
  ['other_income', 'leaf', /^(other (income|gains?)|gain on .*)$/],
  ['other_expense', 'leaf', /^(other (expense|expenses|losses?)|loss on .*)$/],
  ['cfo', 'result', /^(net )?cash (from|provided by|generated (from|by)) operati(ons|ng activities)$/],
  ['capex', 'leaf', /^(capital expenditures?|capex|purchases? of property,? plant and equipment)$/],
  ['fcf', 'result', /^free cash flow$/],
  ['opening_balance', 'leaf', /^(opening|beginning) balance$/],
  ['closing_balance', 'result', /^(closing|ending) balance$/],
  ['opex_item', 'leaf', /\b(selling|marketing|general and administrative|g and a|sg and a|administrative|research and development|r and d|depreciation|amortisation|amortization|salaries|wages|payroll|rent|utilities|insurance|professional fees|other operating expenses?|operating expenses?)\b/],
];
const TOTAL_WORD = /^(total|subtotal|sub total)\b|\btotal$/;

// Words that describe how a figure was obtained, not what it is: "Reported total assets" is total assets.
const QUALIFIER = /^((as )?reported|stated|audited|unaudited|per (the )?(books|ledger|company|management)) /;
// "… per balance sheet" / "… according to the cash flow statement": a figure repeated from another statement
const REFERENCE = /\b(per|from|according to|as shown (in|on)) (the )?(balance sheet|income statement|cash flow( statement)?|statement of (financial position|cash flows?)|p and l|bs)$/;
function classify(label) {
  const full = norm(label);
  if (!full) return { cls: null, kind: 'none', nlabel: full };
  // bracketed notes such as "(including COGS)" or "(USD)" are kept as notes, not as part of the name
  const notes = (String(label).match(/\(([^)]*)\)/g) || []).map((x) => norm(x));
  const core = norm(String(label).replace(/\([^)]*\)/g, ' ')).replace(QUALIFIER, '');
  const extra = { nlabel: full, core, notes: notes.length ? notes : undefined, qualified: core !== full || undefined };
  if (REFERENCE.test(core)) return { cls: 'reference', kind: 'reference', ...extra };
  for (const l of core && core !== full ? [core, full] : [full]) {
    for (const [cls, kind, re] of CLASSES) if (re.test(l)) return { cls, kind, ...extra };
  }
  if (TOTAL_WORD.test(core || full)) return { cls: 'total', kind: 'total', ...extra };
  return { cls: null, kind: 'leaf', ...extra };
}

// Which classes may be summed into a total of a given class. null = any leaf/total that is not a result or ratio.
const COMPONENTS = {
  total_opex: new Set(['opex_item', null, 'total']),
  total_expenses: new Set(['cogs', 'opex_item', 'total_opex', 'interest_expense', 'tax', 'other_expense', null, 'total']),
  total_assets: null, total_liabilities: null, total_equity: null, total: null,
};
const NEVER_COMPONENT = new Set(['revenue', 'gross_profit', 'operating_income', 'pretax_income', 'net_income', 'ebitda', 'cfo', 'fcf', 'closing_balance']);
function canBeComponentOf(totalCls, row, totalLabel = '') {
  if (!row.label || row.kind === 'ratio' || row.kind === 'result' || row.kind === 'reference' || NEVER_COMPONENT.has(row.cls)) return false;
  // a revenue total is the only total that may sum revenue lines
  if (totalCls === 'revenue') return row.cls === 'revenue' || row.cls === null;
  if (row.cls === 'revenue') return false;
  const allowed = COMPONENTS[totalCls];
  if (allowed === undefined || allowed === null) return row.cls !== 'cogs' || /cost|expense/.test(norm(totalLabel));
  return allowed.has(row.cls) || (row.kind === 'total' && allowed.has('total'));
}

// ---------- scale (units) ----------
function scaleOf(text) {
  const t = String(text || '').toLowerCase();
  if (/((in|usd|eur|gbp|us\$|\$|€|£|amounts|figures)\s+(millions|mn|mm)\b)|\((usd|eur|gbp|us\$|\$|€|£)?\s?(millions|mn|mm|m)\)|\$m\b/.test(t)) return 1e6;
  if (/((in|usd|eur|gbp|us\$|\$|€|£|amounts|figures)\s+(thousands|000s?)\b)|\((usd|eur|gbp|us\$|\$|€|£)?\s?(thousands|000s?|k)\)|\$000|['’]000/.test(t)) return 1e3;
  return 1;
}

// ---------- periods ----------
const PERIOD_RE = /^(fy|cy|h[12]|q[1-4])?\s?['’]?(19|20)?\d{2}([-/](19|20)?\d{2})?(\s?(fy|q[1-4]|h[12]))?$|^(q[1-4]|h[12])\s?(fy)?\s?(19|20)\d{2}$|^(19|20)\d{2}$/i;
function periodOf(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (typeof v === 'number') return Number.isInteger(v) && v >= 1900 && v <= 2100 ? String(v) : null;
  if (!PERIOD_RE.test(s.replace(/\s+/g, ' '))) return null;
  if (!/(19|20)\d{2}|['’]\d{2}|^(fy|cy)\s?\d{2}$/i.test(s)) return null;
  return s.toUpperCase().replace(/\s+/g, '');
}
const periodKey = (p) => { if (!p) return null; const m = /(19|20)(\d{2})/.exec(p) || /['’]?(\d{2})$/.exec(p); const yr = m ? (m[2] ? m[1] + m[2] : '20' + m[1]) : p; const q = /(Q[1-4]|H[12])/i.exec(p); return q ? `${q[1].toUpperCase()}-${yr}` : yr; };

// ---------- rows ----------
// A block is a sequence of rows from one sheet or page. Each row: { label, cls, kind, nums: Map(col -> {value, ref, addr}), isBreak, isHeader, r, sheet }
const STATEMENT_LABEL_MAX_WORDS = 9;
function blocks(file) {
  const out = [];
  const ex = file.extract || {};
  for (const sheet of ex.sheets || []) {
    const quoted = /[^A-Za-z0-9_]/.test(sheet.name) ? `'${sheet.name}'` : sheet.name;
    const scale = scaleOf(sheet.rows.slice(0, 4).flat().filter((v) => typeof v === 'string').join(' '));
    const block = { sheet: sheet.name, kind: 'sheet', scale, rows: [], formulas: sheet.formulas || {}, periods: new Map() };
    for (let r = 0; r < sheet.nrows; r++) {
      const row = sheet.rows[r] || [];
      let label = null, labelCol = -1;
      row.forEach((v, c) => { if (label === null && typeof v === 'string' && v.trim() && parseNumber(v) === null) { label = v.trim(); labelCol = c; } });
      const pcols = row.map((v, c) => [c, periodOf(v)]).filter(([, p]) => p);
      // a row of years is a period header only if it has no label (or a period-like one): "Long-term debt 2,100 1,900" is data
      const textual = pcols.some(([c]) => typeof row[c] === 'string' && /[a-z'’]/i.test(row[c]));
      const isPeriodRow = pcols.length >= 1 && pcols.length >= row.filter((v) => v !== '' && v !== null && v !== undefined).length - 1 && (textual || label === null || /year|period|fiscal|\bfy\b|quarter|month|ended|as (of|at)/i.test(label));
      if (isPeriodRow) { block.periods = new Map(pcols); }
      // a text header row naming a period in a column title, e.g. "FY2025 Reported Amount ($)"
      else if (!row.some((v) => typeof v === 'number') && row.some((v, c) => c !== labelCol && typeof v === 'string' && /\b((fy|cy|q[1-4]|h[12])\s?)?(19|20)\d{2}\b/i.test(v))) {
        const m = new Map();
        row.forEach((v, c) => { if (c === labelCol || typeof v !== 'string') return; const x = /\b((fy|cy|q[1-4]|h[12])\s?)?(19|20)\d{2}\b/i.exec(v); if (x) m.set(c, x[0].toUpperCase().replace(/\s+/g, '')); });
        if (m.size) block.periods = m;
      }
      const nums = new Map();
      if (!isPeriodRow) row.forEach((v, c) => {
        if (c === labelCol) return;
        const n = parseNumber(v);
        if (n !== null) nums.set(c, { value: n, raw: v, ref: `${quoted}!${colLetter(c)}${r + 1}`, addr: `${colLetter(c)}${r + 1}`, period: block.periods.get(c) || null, pct: typeof v === 'string' && /%$/.test(v.trim()) });
      });
      const empty = row.every((v) => v === '' || v === null || v === undefined);
      const cl = classify(label);
      block.rows.push({ label, ...cl, nums, isBreak: empty, isHeader: !empty && (isPeriodRow || nums.size === 0), r, sheet: sheet.name });
    }
    out.push(block);
  }
  for (const pg of ex.pages || []) {
    const block = { sheet: `page ${pg.n}`, kind: 'page', page: pg.n, scale: scaleOf(pg.lines.join(' ')) || 1, rows: [], formulas: {}, periods: [] };
    pg.lines.forEach((text, i) => {
      const parts = text.split(/\s{2,}\|\s{2,}|\s\|\s|\t|\s{3,}/).map((x) => x.trim()).filter(Boolean);
      const tokens = numbersInText(text);
      const allPeriods = parts.length >= 1 && parts.every((p) => periodOf(p));
      if (allPeriods && parts.length >= 1) { block.periods = parts.map(periodOf); block.rows.push({ label: null, cls: null, kind: 'header', nums: new Map(), isBreak: false, isHeader: true, r: i, sheet: block.sheet }); return; }
      const firstIdx = tokens.length ? tokens[0].index : text.length;
      const label = text.slice(0, firstIdx).replace(/[|:]+/g, ' ').trim() || null;
      const words = label ? label.split(/\s+/).length : 0;
      const rest = text.slice(firstIdx).replace(/\(?[-−–]?[$€£¥₹]?\s?\d[\d,]*(?:\.\d+)?%?\)?/g, '').replace(/[|\s$€£¥₹%()x–—-]/gi, '');
      const prose = !label || words > STATEMENT_LABEL_MAX_WORDS || rest.length > 0;
      const yearish = (n) => Number.isInteger(n.value) && n.value >= 1900 && n.value <= 2100 && !/[,.$]/.test(n.raw);
      const valid = prose ? [] : tokens.filter((n) => !yearish(n));
      const nums = new Map();
      // right-align numbers to the period header: last number is the last period
      valid.forEach((n, k) => { const col = k - valid.length; const per = block.periods.length ? block.periods[block.periods.length + col] || null : null; nums.set(col, { value: n.value, raw: n.raw, ref: `p.${pg.n} line ${i + 1}`, addr: null, period: per, pct: /%/.test(n.raw) }); });
      const cl = classify(label);
      block.rows.push({ label, ...cl, nums, isBreak: false, isHeader: nums.size === 0 && !prose, isProse: prose, isPageRow: true, r: i, sheet: block.sheet });
    });
    out.push(block);
  }
  return out;
}

const fmt = (n) => { if (typeof n !== 'number' || !Number.isFinite(n)) return String(n); const a = Math.abs(n); return n.toLocaleString('en-US', { maximumFractionDigits: a >= 1000 ? 0 : a >= 1 ? 2 : 4 }); };
function decimals(n) { const s = String(n); if (/e/i.test(s)) return 6; const i = s.indexOf('.'); return i < 0 ? 0 : Math.min(6, s.length - i - 1); }
// rounding tolerance: each displayed figure may be off by half a unit of its last digit
function closeEnough(a, b, parts, sample = []) {
  const d = Math.max(0, ...sample.map(decimals));
  const half = 0.5 * 10 ** -d;
  const tol = Math.max(1e-9, half * Math.max(1, parts) * (d === 0 && sample.every(Number.isInteger) ? 1 : 1), Math.abs(b) * 1e-6, 0.011 * (d > 0 ? 1 : 0));
  return Math.abs(a - b) <= tol;
}
// "stated 2,830 is 100 lower (3.4%) than the 2,930 its 3 components add up to"
function describeGap(stated, recomputed, what) {
  const diff = stated - recomputed;
  const pct = recomputed !== 0 ? Math.abs(diff / recomputed) * 100 : null;
  return { difference: diff, direction: diff > 0 ? 'overstated' : 'understated', pct,
    text: `stated ${fmt(stated)} is ${fmt(Math.abs(diff))} ${diff > 0 ? 'higher' : 'lower'}${pct !== null ? ` (${pct < 0.1 ? pct.toFixed(2) : pct.toFixed(1)}%)` : ''} than the ${fmt(recomputed)} ${what}` };
}

// ---------- formulas ----------
// SUM(B8:B10), SUM(B8,B9,B10), B8+B9+B10 → list of addresses on the same sheet; null for anything else.
function sumFormulaRefs(f) {
  if (!f) return null;
  const s = String(f).replace(/\$/g, '').replace(/\s+/g, '').toUpperCase();
  if (/!/.test(s)) return null; // cross-sheet: not resolved here
  const expand = (a, b) => {
    const m1 = /^([A-Z]{1,3})(\d+)$/.exec(a), m2 = /^([A-Z]{1,3})(\d+)$/.exec(b);
    if (!m1 || !m2) return null;
    const c1 = colIndex(m1[1]), c2 = colIndex(m2[1]), r1 = +m1[2], r2 = +m2[2];
    const out = [];
    for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) out.push(`${colLetter(c)}${r}`);
    return out;
  };
  let m = /^SUM\(([^()]+)\)$/.exec(s);
  const parts = m ? m[1].split(',') : /^[A-Z]{1,3}\d+(\+[A-Z]{1,3}\d+)+$/.test(s) ? s.split('+') : null;
  if (!parts) return null;
  const out = [];
  for (const p of parts) {
    if (/^[A-Z]{1,3}\d+:[A-Z]{1,3}\d+$/.test(p)) { const e = expand(...p.split(':')); if (!e) return null; out.push(...e); }
    else if (/^[A-Z]{1,3}\d+$/.test(p)) out.push(p);
    else return null;
  }
  return out;
}

// ---------- totals ----------
function rowValue(row, col) { const c = row.nums.get(col); return c ? c.value : undefined; }
function sameValues(a, b) { if (a.nums.size !== b.nums.size || !a.nums.size) return false; for (const [c, v] of a.nums) { const o = b.nums.get(c); if (!o || o.value !== v.value) return false; } return true; }

// Words that say what a total is about ("total current liabilities" → liabilities).
const QUALIFIERS = new Set(['total', 'subtotal', 'sub', 'and', 'of', 'the', 'current', 'non', 'noncurrent', 'long', 'short', 'term', 'other', 'net', 'grand', "shareholders'", "stockholders'", "owners'", 's']);
const STRIP = new Set(['total', 'subtotal', 'sub', 'the', 'of', 'grand', 's']);
const words = (l) => norm(l).split(' ').filter((w) => w && !STRIP.has(w)).map((w) => w.replace(/ies$/, 'y').replace(/s$/, ''));
// A subtotal belongs under a grand total when it is a more specific version of (one part of) it:
// "current liabilities" under "liabilities", "liabilities" under "liabilities and equity" — but not
// "current assets" under "non-current assets" (siblings) or anything about assets under liabilities.
function underTotal(sub, total) {
  if (total.cls === 'total_expenses' && ['total_opex', 'cogs'].includes(sub.cls)) return true;
  const sw = new Set(words(sub.label));
  const parts = norm(total.label).replace(/^total /, '').split(/ and /).map((p) => words(p)).filter((p) => p.length);
  if (!parts.length) return true;
  return parts.some((p) => p.every((w) => sw.has(w)));
}
function fitsAll(T, arr) {
  return [...T.nums.keys()].every((col) => { const p = arr.filter((r) => r.nums.has(col)); return p.length >= 1 && closeEnough(p.reduce((s, r) => s + r.nums.get(col).value, 0), T.nums.get(col).value, p.length, p.map((r) => r.nums.get(col).value)); });
}

// Work out the component rows of the total at index ti. Returns { leaf, leafAll, nested, duplicates }.
//   leaf:    the contiguous detail lines directly above the total (stops at a subtotal, result, ratio, header or blank row);
//            an exact repeat of a line (same label, same values) is set aside in `duplicates`; leafAll keeps it
//   nested:  earlier subtotals that belong to this total (same subject, e.g. "current liabilities" under "liabilities")
//            plus the detail lines they do not already cover — used for grand totals such as total assets
function componentsOf(rows, ti, depth = 0) {
  const T = rows[ti];
  const tcls = T.cls === 'total' || !T.cls ? 'total' : T.cls;
  const stop = (r) => r.isBreak || r.isHeader || r.isProse;
  const foreign = (r) => r.kind === 'result' || r.kind === 'ratio' || (r.cls === 'revenue' && tcls !== 'revenue');
  const leaf = [], leafAll = [], duplicates = [];
  let i = ti - 1;
  for (; i >= 0; i--) {
    const r = rows[i];
    if (stop(r) || r.kind === 'total' || foreign(r) || !r.nums.size || (r.isPageRow && r.nums.size !== T.nums.size)) break;
    if (!canBeComponentOf(tcls, r, T.label)) continue;
    leafAll.push(r);
    const dup = leaf.find((x) => x.nlabel && x.nlabel === r.nlabel && sameValues(x, r));
    if (dup) duplicates.push({ row: r, of: dup }); else leaf.push(r);
  }
  const nested = [];
  if (depth < 4 && i >= 0 && rows[i].kind === 'total' && !stop(rows[i]) && canBeComponentOf(tcls, rows[i], T.label) && underTotal(rows[i], T)) {
    nested.push(...leaf);
    let j = i;
    while (j >= 0) {
      const r = rows[j];
      if (stop(r) || foreign(r)) break;
      if (r.kind === 'total') {
        if (!canBeComponentOf(tcls, r, T.label) || !underTotal(r, T)) break;
        nested.push(r);
        // skip everything this subtotal already covers (its own detail lines and sub-subtotals)
        j = Math.min(j, componentsOf(rows, j, depth + 1).start) - 1;
        continue;
      }
      if (r.nums.size && canBeComponentOf(tcls, r, T.label)) nested.push(r);
      j--;
    }
  }
  leaf.reverse(); leafAll.reverse(); nested.reverse();
  const nestedOut = nested.length > leaf.length ? nested : [];
  // the rows this total covers: the set that actually adds up to it (detail lines first), else the detail lines
  const chosen = fitsAll(T, leafAll) || fitsAll(T, leaf) || !nestedOut.length || !fitsAll(T, nestedOut) ? leafAll : nestedOut;
  let start = ti;
  for (const r of chosen) { const k = rows.indexOf(r); start = Math.min(start, r.kind === 'total' && depth < 4 ? componentsOf(rows, k, depth + 1).start : k); }
  return { leaf, leafAll, nested: nestedOut, duplicates, start };
}

function totalChecks(file) {
  const findings = [];
  for (const block of blocks(file)) {
    const rows = block.rows;
    rows.forEach((T, ti) => {
      if (T.kind !== 'total' || !T.nums.size || T.isProse) return;
      const { leaf: leafUnique, leafAll, nested, duplicates } = componentsOf(rows, ti);
      // A repeated line (same label and values) may be a genuine second item or an accidental copy.
      // The total decides: if it only adds up with the line counted once, the repeat is reported as a duplicate.
      let leaf = leafAll;
      if (duplicates.length) {
        const fits = (arr) => [...T.nums.keys()].every((col) => { const p = arr.filter((r) => r.nums.has(col)); return p.length >= 2 && closeEnough(p.reduce((s, r) => s + r.nums.get(col).value, 0), T.nums.get(col).value, p.length, p.map((r) => rowValue(r, col))); });
        if (!fits(leafAll) && fits(leafUnique)) {
          leaf = leafUnique;
          for (const d of duplicates) findings.push({ check: 'duplicate_line', ok: false, ref: [...d.row.nums.values()][0].ref, label: d.row.label,
            message: `"${d.row.label}" appears twice with identical values (${[...d.of.nums.values()][0].ref} and ${[...d.row.nums.values()][0].ref}). ${T.label} only adds up if it is counted once, so the second line looks like an accidental copy.` });
        } else if (!fits(leafAll)) {
          for (const d of duplicates) findings.push({ check: 'duplicate_line', ok: false, severity: 'info', ref: [...d.row.nums.values()][0].ref, label: d.row.label,
            message: `"${d.row.label}" appears twice with identical values (${[...d.of.nums.values()][0].ref} and ${[...d.row.nums.values()][0].ref}); it may be a repeated entry.` });
        }
      }
      for (const [col, cell] of T.nums) {
        // 1) the spreadsheet's own formula defines the components exactly
        const f = cell.addr && block.formulas[cell.addr];
        const refs = sumFormulaRefs(f);
        if (refs) {
          const byAddr = new Map(rows.flatMap((r) => [...r.nums.values()].map((n) => [n.addr, { n, r }])));
          const parts = refs.map((a) => byAddr.get(a)).filter(Boolean);
          if (parts.length) {
            const sum = parts.reduce((s, p) => s + p.n.value, 0);
            const ok = closeEnough(sum, cell.value, parts.length, parts.map((p) => p.n.value));
            const g = describeGap(cell.value, sum, `its formula =${f} adds up to`);
            findings.push({ check: 'total_sum', ok, ref: cell.ref, label: T.label, period: cell.period, stated: cell.value, recomputed: round6(sum), basis: 'formula',
              components: parts.map((p) => ({ label: p.r.label, value: p.n.value, ref: p.n.ref })), difference: ok ? 0 : g.difference, direction: ok ? null : g.direction,
              message: ok ? `${T.label} (${cell.ref}) matches its formula =${f}.` : `${T.label} at ${cell.ref}: ${g.text}.` });
            continue;
          }
        }
        // 2) structure: detail lines directly above, or (for grand totals) earlier subtotals plus uncovered lines
        let a = leaf.filter((r) => r.nums.has(col));
        const b = nested.filter((r) => r.nums.has(col));
        let note = null, assumption = null;
        const cogs = T.cls === 'total_opex' ? cogsInSection(rows, ti).filter((r) => r.nums.has(col)) : [];
        if (cogs.length && a.length) {
          const without = a.reduce((s, r) => s + r.nums.get(col).value, 0), withC = without + cogs.reduce((s, r) => s + Math.abs(r.nums.get(col).value) * Math.sign(a[0].nums.get(col).value || 1), 0);
          const inc = includesCogs(rows, ti, col);
          if (inc.decided) { a = [...cogs, ...a]; }
          note = `Its listed lines add up to ${fmt(without)} without ${cogs.map((r) => r.label).join(', ')} and ${fmt(withC)} with it.`;
          assumption = inc.decided
            ? `"${T.label}" is treated as including ${cogs.map((r) => r.label).join(', ')}: there is no gross profit line, and ${inc.why}.`
            : `"${T.label}" is treated as excluding ${cogs.map((r) => r.label).join(', ')} (the usual definition of operating expenses); the statement does not show otherwise.`;
        }
        const sum = (arr) => arr.reduce((s, r) => s + r.nums.get(col).value, 0);
        const okA = a.length >= 2 && closeEnough(sum(a), cell.value, a.length, a.map((r) => rowValue(r, col)));
        const okB = b.length >= 2 && closeEnough(sum(b), cell.value, b.length, b.map((r) => rowValue(r, col)));
        let use = null, ok = false, basis = 'structure';
        if (okA) { use = a; ok = true; }
        else if (okB) { use = b; ok = true; basis = 'structure (includes subtotals)'; }
        else if (a.length >= 2) use = a;
        else if (b.length >= 2) { use = b; basis = 'structure (includes subtotals)'; }
        if (!use) continue;
        const s = sum(use);
        const g = describeGap(cell.value, s, `its ${use.length} component lines add up to`);
        // a typed-in total next to formula totals in the same row is worth pointing out
        const rowFormulaCols = [...T.nums.values()].filter((n) => n.addr && sumFormulaRefs(block.formulas[n.addr]));
        const hard = cell.addr && rowFormulaCols.length && !block.formulas[cell.addr];
        findings.push({ check: 'total_sum', ok, ref: cell.ref, label: T.label, period: cell.period, stated: cell.value, recomputed: round6(s), basis, assumption: assumption || undefined,
          components: use.map((r) => ({ label: r.label, value: r.nums.get(col).value, ref: r.nums.get(col).ref })), difference: ok ? 0 : g.difference, direction: ok ? null : g.direction,
          excluded: excludedNote(rows, ti, use), note: note || undefined,
          message: (ok ? `${T.label} (${cell.ref}) equals the sum of its ${use.length} components.` : `${T.label} at ${cell.ref}: ${g.text} (${use.map((r) => r.label).join(', ')}).${hard ? ` This cell is a typed-in value, while ${rowFormulaCols.map((n) => n.addr).join(', ')} in the same row use a formula.` : ''}`) + (note && !ok ? ` ${note}` : '') });
      }
    });
  }
  return findings;
}
// Cost of sales lines that sit inside the same section as an operating-expense total (no gross profit line between).
function cogsInSection(rows, ti) {
  const out = [];
  for (let i = ti - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.isBreak || r.isHeader || r.isProse || r.kind === 'total' || r.kind === 'result' || r.cls === 'revenue') break;
    if (r.cls === 'cogs' && r.nums.size) out.push(r);
  }
  return out;
}
// Does an operating-expense total include cost of sales? Only if the statement itself says so:
// there is no gross profit line, and operating income is reported as revenue minus this total.
function includesCogs(rows, ti, col) {
  // the label itself can say so: "Total operating expenses (including COGS)"
  const said = (rows[ti].notes || []).concat(rows[ti].nlabel || '').join(' ');
  if (/\b(including|incl|inc|includes)\b.*\b(cogs|cost of (goods sold|sales|revenue))\b/.test(said)) return { decided: true, why: 'its label says it includes cost of goods sold' };
  if (/\b(excluding|excl|excludes)\b.*\b(cogs|cost of (goods sold|sales|revenue))\b/.test(said)) return { decided: false, excluded: true };
  if (rows.some((r) => r.cls === 'gross_profit' && r.nums.size)) return { decided: false };
  const rev = rows.find((r) => r.cls === 'revenue' && r.nums.has(col)), oi = rows.slice(ti + 1).find((r) => r.cls === 'operating_income' && r.nums.has(col));
  if (!rev || !oi) return { decided: false };
  const v = rev.nums.get(col).value - Math.abs(rows[ti].nums.get(col).value);
  if (Math.abs(v - oi.nums.get(col).value) <= Math.max(0.011, Math.abs(v) * 1e-6)) return { decided: true, why: `${oi.label} (${oi.nums.get(col).ref}) equals ${rev.label} minus this total` };
  return { decided: false };
}
function excludedNote(rows, ti, used) {
  // lines in the same section that were deliberately not summed (e.g. revenue or margins above an expense total)
  const ex = [];
  for (let i = ti - 1; i >= 0 && ex.length < 6; i--) {
    const r = rows[i];
    if (r.isBreak || r.isHeader) break;
    if (!used.includes(r) && r.nums.size) ex.push(`${r.label} (${r.kind === 'ratio' ? 'ratio' : r.cls ? r.cls.replace(/_/g, ' ') : r.kind})`);
  }
  return ex.length ? ex : undefined;
}
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const per = (cell) => (cell.period && !cell.addr ? ` (${cell.period})` : '');

// An identity that fails only because one of its inputs is a total already shown to be wrong is a consequence of
// that error, not a second, independent inconsistency. Recompute it with the corrected total to decide.
function linkDerived(findings) {
  const badTotals = new Map(findings.filter((f) => f.check === 'total_sum' && !f.ok).map((f) => [f.ref, f]));
  for (const f of findings) {
    if (!f.ok && f.via_total && badTotals.has(f.via_total)) {
      f.derived_from = [f.via_total]; f.severity = 'info';
      f.message += ` This is the same problem as the ${badTotals.get(f.via_total).label} error, carried into this line.`;
      continue;
    }
    if (f.ok || f.check !== 'identity' || !f.components) continue;
    const hit = f.components.filter((c) => badTotals.has(c.ref));
    if (!hit.length) continue;
    // replace each wrong total by its recomputed value; role says whether it is added or subtracted
    const corrected = f.recomputed + hit.reduce((s, c) => { const rec = badTotals.get(c.ref).recomputed; return s + ((c.role || 1) < 0 ? -(Math.abs(rec) - Math.abs(c.value)) : rec - c.value); }, 0);
    if (Math.abs(corrected - f.stated) <= Math.max(0.011, Math.abs(f.stated) * 1e-6)) {
      f.derived_from = hit.map((c) => c.ref);
      f.severity = 'info';
      f.stated_correct = true; // the line itself is right; only the total it is compared with is wrong
      f.message += ` This follows from the error in ${hit.map((c) => `${c.label} (${c.ref})`).join(', ')}: with its recomputed value the identity holds, so it is the same problem, not a second one.`;
    }
  }
  // A line that is consistent with its inputs but uses a misstated figure inherits the misstatement:
  // "Net income = Operating income − interest − tax" holds, yet operating income is overstated by 30,000,
  // so the reported net income is overstated by the same 30,000.
  const wrong = new Map(findings.filter((f) => !f.ok && !f.stated_correct && typeof f.stated === 'number' && typeof f.recomputed === 'number' && ['total_sum', 'identity'].includes(f.check)).map((f) => [f.ref, f]));
  const extra = [], seen = new Set();
  // repeat until nothing new is inherited: lines are not always listed in calculation order
  for (let pass = 0, grew = true; grew && pass < 10; pass++) {
  grew = false;
  for (const f of findings) {
    if (!f.ok || f.check !== 'identity' || !f.components || typeof f.stated !== 'number' || seen.has(f)) continue;
    const hit = f.components.filter((c) => wrong.has(c.ref) && c.ref !== f.ref);
    if (!hit.length) continue;
    const shift = hit.reduce((s, c) => { const w = wrong.get(c.ref); return s + ((c.role || 1) < 0 ? -1 : 1) * (w.stated - w.recomputed); }, 0);
    if (Math.abs(shift) <= Math.max(0.011, Math.abs(f.stated) * 1e-6)) continue;
    const corrected = f.stated - shift;
    const what = String(f.label).split(' = ')[0];
    const roots = [...new Set(hit.flatMap((c) => { const w = wrong.get(c.ref); return w.derived_from || (w.via_total ? [w.via_total] : [w.ref]); }))];
    const pf = { check: 'propagated_error', ok: false, severity: 'medium', ref: f.ref, label: what, rule: f.label, period: f.period, stated: f.stated, recomputed: round6(corrected), difference: round6(shift), direction: shift > 0 ? 'overstated' : 'understated', derived_from: roots,
      components: f.components,
      message: `${what} at ${f.ref} is calculated correctly (${f.label}), but it uses ${hit.map((c) => `${c.label} (${c.ref})`).join(', ')}, which is misstated; with the recomputed value it would be ${fmt(corrected)}, so the reported ${fmt(f.stated)} is ${fmt(Math.abs(shift))} too ${shift > 0 ? 'high' : 'low'} (${shift > 0 ? 'overstated' : 'understated'}). Same root cause as ${roots.join(', ')}.` };
    extra.push(pf);
    wrong.set(f.ref, pf); // a later line that uses this one inherits it too
    seen.add(f); grew = true;
  }
  }
  findings.push(...extra);
  return findings;
}

// ---------- identities ----------
// Each identity is result = Σ plus − Σ|minus|. Rows are found by class within one sheet/page.
const IDENTITIES = [
  { name: 'Gross profit = Revenue − Cost of sales', result: 'gross_profit', plus: ['revenue'], minus: ['cogs'] },
  { name: 'Operating income = Gross profit − Operating expenses', result: 'operating_income', plus: ['gross_profit'], minus: ['total_opex'] },
  { name: 'Operating income = Revenue − Total costs and expenses', result: 'operating_income', plus: ['revenue'], minus: ['total_expenses'], unless: ['gross_profit'] },
  { name: 'Net income = Income before tax − Income tax', result: 'net_income', plus: ['pretax_income'], minus: ['tax'] },
  // when a 'total liabilities and equity' line exists it is checked against total assets instead (one finding, not two)
  { name: 'Total assets = Total liabilities + Total equity', result: 'total_assets', plus: ['total_liabilities', 'total_equity'], minus: [], unless: ['total_le'] },
  { name: 'Total liabilities and equity = Total assets', result: 'total_le', plus: ['total_assets'], minus: [] },
  { name: 'Free cash flow = Cash from operations − Capital expenditure', result: 'fcf', plus: ['cfo'], minus: ['capex'] },
  { name: 'Closing balance = Opening balance + Deposits − Withdrawals', result: 'closing_balance', plus: ['opening_balance', /^total (deposits|credits)$/], minus: [/^total (withdrawals|debits)$/] },
];
const MARGINS = [
  { name: 'Gross margin = Gross profit ÷ Revenue', re: /^gross (profit )?margin( %| percent(age)?)?$|^gross margin %$/, num: 'gross_profit' },
  { name: 'Operating margin = Operating income ÷ Revenue', re: /^(operating|ebit) margin( %)?$/, num: 'operating_income' },
  { name: 'Net margin = Net income ÷ Revenue', re: /^net (profit |income )?margin( %)?$/, num: 'net_income' },
];

function identityChecks(file) {
  const findings = [];
  for (const block of blocks(file)) {
    const rows = block.rows.filter((r) => r.nums.size && !r.isProse);
    const find = (k) => rows.find((r) => (k instanceof RegExp ? k.test(r.nlabel || '') : r.cls === k) && r.kind !== 'ratio');
    for (const id of IDENTITIES) {
      const res = find(id.result);
      if (!res || (id.unless || []).some((u) => find(u))) continue;
      const plus = id.plus.map(find), minus = id.minus.map(find);
      if (plus.some((x) => !x) || minus.some((x) => !x)) continue;
      for (const [col, cell] of res.nums) {
        if (plus.some((p) => !p.nums.has(col)) || minus.some((m) => !m.nums.has(col))) continue;
        const parts = [...plus, ...minus].map((p) => p.nums.get(col).value);
        const v = plus.reduce((s, p) => s + p.nums.get(col).value, 0) - minus.reduce((s, m) => s + Math.abs(m.nums.get(col).value), 0);
        findings.push(identityFinding(id.name, cell, v, [...plus, ...minus], col, parts, [...plus.map(() => 1), ...minus.map(() => -1)]));
      }
    }
    // Result lines bridged by the lines between them: income before tax from operating income (interest, other items),
    // and net income from operating income when there is no income-before-tax line (e.g. "interest and tax").
    const oi = find('operating_income'), pt = find('pretax_income'), ni = find('net_income');
    if (oi && pt) findings.push(...bridgeCheck(block, oi, pt, 'Income before tax = Operating income − Interest and other items'));
    if (oi && ni && !pt) findings.push(...bridgeCheck(block, oi, ni, 'Net income = Operating income − Interest, tax and other items'));
    // Operating income from the detail lines when the statement has no gross profit line
    const rev0 = find('revenue'), cogs0 = find('cogs'), opx = find('total_opex');
    if (oi && rev0 && !find('gross_profit') && !find('total_expenses')) {
      const a = block.rows.indexOf(rev0), b = block.rows.indexOf(oi);
      const lines = block.rows.slice(a + 1, b).filter((r) => r.nums.size && !r.isProse && r.kind === 'leaf' && (r.cls === 'cogs' || r.cls === 'opex_item' || (r.cls === null && /expense|cost/.test(r.nlabel || ''))));
      if (lines.length >= 2) for (const [col, cell] of oi.nums) {
        if (!rev0.nums.has(col) || lines.some((r) => !r.nums.has(col))) continue;
        const v = rev0.nums.get(col).value - lines.reduce((s, r) => s + Math.abs(r.nums.get(col).value), 0);
        const f = identityFinding('Operating income = Revenue − Cost of sales − Operating expense lines', cell, v, [rev0, ...lines], col, [rev0.nums.get(col).value, ...lines.map((r) => r.nums.get(col).value)], [1, ...lines.map(() => -1)]);
        if (!f.ok && opx && opx.nums.has(col)) {
          const viaTotal = rev0.nums.get(col).value - Math.abs(opx.nums.get(col).value);
          if (Math.abs(viaTotal - cell.value) <= 0.011) { f.via_total = opx.nums.get(col).ref; f.message += ` It equals ${rev0.label} minus the stated ${opx.label} (${opx.nums.get(col).ref}), so it was computed from that total.`; }
        }
        findings.push(f);
      }
    }
    // margins stated in the source
    const rev = find('revenue');
    for (const m of MARGINS) {
      const row = block.rows.find((r) => r.nums.size && m.re.test(r.nlabel || ''));
      const num = find(m.num);
      if (!row || !num || !rev) continue;
      for (const [col, cell] of row.nums) {
        if (!num.nums.has(col) || !rev.nums.has(col) || !rev.nums.get(col).value) continue;
        const ratio = num.nums.get(col).value / rev.nums.get(col).value;
        const asPct = cell.pct || Math.abs(cell.value) > 1.5;
        const recomputed = asPct ? ratio * 100 : ratio;
        const d = typeof cell.raw === 'string' ? (/\.(\d+)/.exec(cell.raw) || ['', ''])[1].length : decimals(cell.value);
        const tol = 0.5 * 10 ** -d * 1.0001 + (asPct ? 0.0001 : 0.000001);
        const ok = Math.abs(recomputed - cell.value) <= tol;
        const show = (x) => asPct ? `${fmt(x)}%` : fmt(x);
        findings.push({ check: 'margin', ok, ref: cell.ref, label: m.name, period: cell.period, stated: cell.value, recomputed: round6(recomputed),
          components: [num, rev].map((p) => ({ label: p.label, value: p.nums.get(col).value, ref: p.nums.get(col).ref })), difference: ok ? 0 : cell.value - recomputed, direction: ok ? null : cell.value > recomputed ? 'overstated' : 'understated',
          message: ok ? `${m.name} holds at ${cell.ref} (${show(cell.value)}).` : `${m.name} fails at ${cell.ref}: stated ${show(cell.value)} is ${fmt(Math.abs(cell.value - recomputed))}${asPct ? ' percentage points' : ''} ${cell.value > recomputed ? 'higher' : 'lower'} than the ${show(recomputed)} recomputed from ${num.label} and ${rev.label}.` });
      }
    }
  }
  return findings;
}
function bridgeCheck(block, from, to, name) {
  const out = [];
  const all = block.rows, a = all.indexOf(from), b = all.indexOf(to);
  const bridge = a >= 0 && b > a ? all.slice(a + 1, b).filter((r) => r.nums.size && !r.isProse && r.kind !== 'ratio') : null;
  if (!bridge || !bridge.length || bridge.length > 8 || bridge.some((r) => r.kind === 'result' || r.kind === 'total')) return out;
  const signOf = (r) => ['interest_expense', 'other_expense', 'tax'].includes(r.cls) || /\b(expense|expenses|cost|costs|loss|losses|tax|taxes|charge)\b/.test(r.nlabel || '') && !/\bincome\b.*\bexpense\b|\bnet\b/.test(r.nlabel || '') ? -1
    : ['interest_income', 'other_income'].includes(r.cls) || /\b(income|gain|gains)\b/.test(r.nlabel || '') && !/\bexpense\b/.test(r.nlabel || '') ? 1 : 0;
  for (const [col, cell] of to.nums) {
    if (!from.nums.has(col) || bridge.some((r) => !r.nums.has(col))) continue;
    let v = from.nums.get(col).value; const unclear = [];
    for (const r of bridge) { const x = r.nums.get(col).value, sg = signOf(r); if (sg < 0) v -= Math.abs(x); else if (sg > 0) v += Math.abs(x); else { v += x; unclear.push(r.label); } }
    const f = identityFinding(name, cell, v, [from, ...bridge], col, [from.nums.get(col).value, ...bridge.map((r) => r.nums.get(col).value)], [1, ...bridge.map((r) => signOf(r) || 1)]);
    if (unclear.length) f.assumption = `The sign of ${unclear.map((x) => `"${x}"`).join(', ')} is taken as shown (positive adds, negative subtracts), because the label does not say whether it is income or expense.`;
    out.push(f);
  }
  return out;
}
function identityFinding(name, cell, v, rows, col, parts, roles = []) {
  const ok = closeEnough(v, cell.value, rows.length, [cell.value, ...parts]);
  const g = describeGap(cell.value, v, 'the components give');
  return { check: 'identity', ok, ref: cell.ref, label: name, period: cell.period, stated: cell.value, recomputed: round6(v),
    components: rows.map((p, i) => ({ label: p.label, value: p.nums.get(col).value, ref: p.nums.get(col).ref, role: roles[i] || 1 })), difference: ok ? 0 : g.difference, direction: ok ? null : g.direction,
    message: ok ? `${name} holds at ${cell.ref}${per(cell)}.` : `${name} fails at ${cell.ref}${per(cell)}: ${g.text}.` };
}

// ---------- line items for cross-source comparison ----------
// Only rows with a recognised class (or a specific multi-word label) and a known period are comparable.
function lineItems(file) {
  const out = [];
  for (const block of blocks(file)) {
    for (const r of block.rows) {
      if (!r.nums.size || r.isProse || r.kind === 'ratio' || !r.label) continue;
      const unit = block.kind === 'sheet' ? `${file.id}|${block.sheet}` : file.id;
      const where = block.kind === 'sheet' && (file.extract.sheets || []).length > 1 ? `${file.name} › ${block.sheet}` : file.name;
      const key = r.cls && !['total', 'opex_item'].includes(r.cls) ? r.cls : r.nlabel.split(' ').length >= 2 ? `label:${r.nlabel}` : null;
      if (!key) continue;
      for (const n of r.nums.values()) {
        if (!n.period) continue;
        out.push({ key, label: r.label, period: n.period, pkey: periodKey(n.period), value: n.value, scale: block.scale, ref: n.ref, file_id: file.id, file_name: where, unit });
      }
    }
  }
  return out;
}

// Compare the same line item and period across different files.
function crossSourceConflicts(files) {
  const items = files.filter((f) => f.status !== 'failed' && f.extract).flatMap((f) => lineItems(f));
  const groups = new Map();
  for (const it of items) { const k = `${it.key}|${it.pkey}`; (groups.get(k) || groups.set(k, []).get(k)).push(it); }
  const out = [], agree = [];
  for (const g of groups.values()) {
    // a source is one file, or one sheet of a workbook (e.g. a statement sheet and an annual-report sheet)
    const units = [...new Set(g.map((x) => x.unit))];
    if (units.length < 2) continue;
    const firstPer = units.map((u) => g.find((x) => x.unit === u));
    for (let i = 0; i < firstPer.length; i++) for (let j = i + 1; j < firstPer.length; j++) {
      const a = firstPer[i], b = firstPer[j];
      let va = a.value, vb = b.value, assumption = null;
      if (a.scale !== b.scale) {
        if (a.scale === 1 || b.scale === 1) assumption = `${a.scale === 1 ? a.file_name : b.file_name} does not state its units; it is assumed to use the same units as ${a.scale === 1 ? b.file_name : a.file_name}.`;
        else { va = a.value * a.scale; vb = b.value * b.scale; }
      }
      const tol = Math.max(0.5 * 10 ** -Math.min(decimals(va), decimals(vb)) * 1.0001, Math.max(Math.abs(va), Math.abs(vb)) * 1e-6);
      if (Math.abs(va - vb) <= tol) { agree.push({ a, b }); continue; }
      const diff = vb - va, pct = va ? Math.abs(diff / va) * 100 : null;
      out.push({ key: a.key, label: a.label, period: a.period, a, b, difference: diff, pct, assumption,
        message: `${cap(a.label)} (${a.period}) differs between sources: ${b.file_name} (${b.ref}) states ${fmt(b.value)}, ${fmt(Math.abs(diff))} ${diff > 0 ? 'higher' : 'lower'}${pct !== null ? ` (${pct.toFixed(1)}%)` : ''} than ${fmt(a.value)} in ${a.file_name} (${a.ref}).` });
    }
  }
  return { conflicts: out, agreements: agree.length };
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- calculation semantics ----------
// Classify what a calculation computes from its description, e.g. "FY2024 total operating expenses" → total_opex.
function calcTarget(description) {
  const d = norm(description).replace(/\b(fy|cy)?\s?(19|20)\d{2}\b/g, ' ').replace(/\b(q[1-4]|h[12])\b/g, ' ').replace(/\s+/g, ' ').trim();
  const c = classify(d);
  if (c.kind === 'ratio') return { cls: 'ratio', label: d };
  if (c.cls) return { cls: c.cls, label: d };
  // descriptions like "sum of operating expenses", "operating expenses for FY2024"
  const c2 = classify(d.replace(/^(sum of|calculated|computed|total of|recomputed)\s+/, '').replace(/\s+(for|in|of)\s+.*$/, ''));
  if (c2.cls) return { cls: c2.cls === 'opex_item' && /operating expenses?$/.test(c2.label) ? 'total_opex' : c2.cls, label: d };
  if (/^total\b|\btotal$/.test(d)) return { cls: 'total', label: d };
  return { cls: null, label: d };
}
function periodIn(text) { const m = /\b((fy|cy|q[1-4]|h[12])\s?)?((19|20)\d{2})\b/i.exec(String(text || '')); return m ? periodKey(m[0]) : null; }

module.exports = { linkDerived, classify, blocks, totalChecks, identityChecks, lineItems, crossSourceConflicts, calcTarget, canBeComponentOf, periodIn, periodKey, scaleOf, sumFormulaRefs, describeGap, norm };
