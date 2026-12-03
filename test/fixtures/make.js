// Generates the validation fixtures used by test/test_finproc.py, test/verify.test.js and the Rust tests.
// Every figure is invented for testing; the defects are listed next to each sheet.
// Run: node test/fixtures/make.js
const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');
const out = __dirname;

const n = (v, f) => (f ? { t: 'n', v, f } : { t: 'n', v });
const s = (v) => ({ t: 's', v });
function sheet(rows) {
  const ws = {};
  let maxC = 0;
  rows.forEach((row, r) => row.forEach((cell, c) => {
    if (cell === null || cell === undefined) return;
    ws[XLSX.utils.encode_cell({ r, c })] = typeof cell === 'object' ? cell : typeof cell === 'number' ? n(cell) : s(cell);
    maxC = Math.max(maxC, c);
  }));
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: maxC } });
  return ws;
}

const wb = XLSX.utils.book_new();
// Income statement. Defects:
//  - C8 "Total operating expenses" saves 999 although =SUM(C6:C7) gives 120 + 75 = 195 (stale result)
//  - C7 "Administrative" is blank while FY2023 has a figure (missing value)
//  - C11 net margin is the error #DIV/0! (an error code, not a number)
//  - B12 "Other income" is the text "1,2O0" (letter O instead of zero)
//  - C12 "Other income" is the number 45 typed as text
XLSX.utils.book_append_sheet(wb, sheet([
  ['Line item', 'FY2023', 'FY2024'],
  ['Revenue', 1000, 1200],
  ['Cost of sales', 600, 700],
  ['Gross profit', n(400, 'B2-B3'), n(500, 'C2-C3')],
  ['Operating expenses'],
  ['Selling', 100, 120],
  ['Administrative', 80, null],
  ['Total operating expenses', n(180, 'SUM(B6:B7)'), n(999, 'SUM(C6:C7)')],
  ['Operating income', n(220, 'B4-B8'), n(380, 'C4-C8')],
  ['Net income', 150, 210],
  ['Net margin %', n(15, 'B10/B2*100'), { t: 'e', v: 7, w: '#DIV/0!' }],
  ['Other income', '1,2O0', '45'],
]), 'Income Statement');

// Cash flow. FY2023 reconciles; FY2024 net change is stated as 160 but 310 − 95 − 80 = 135,
// and opening 330 + 160 ≠ closing 465 (465 = 330 + 135).
XLSX.utils.book_append_sheet(wb, sheet([
  ['Cash flow statement', 'FY2023', 'FY2024'],
  ['Net cash from operating activities', 300, 310],
  ['Net cash used in investing activities', -120, -95],
  ['Net cash used in financing activities', -50, -80],
  ['Net increase in cash and cash equivalents', 130, 160],
  ['Cash and cash equivalents at beginning of year', 200, 330],
  ['Cash and cash equivalents at end of year', 330, 465],
]), 'Cash Flow');

// Balance sheet. FY2023 balances; FY2024 assets 2,100 vs liabilities + equity 1,250 + 800 = 2,050.
XLSX.utils.book_append_sheet(wb, sheet([
  ['Balance sheet', 'FY2023', 'FY2024'],
  ['Total assets', 2000, 2100],
  ['Total liabilities', 1200, 1250],
  ['Total equity', 800, 800],
]), 'Balance Sheet');

// A grand total whose SUM range includes a subtotal and that subtotal's own lines.
XLSX.utils.book_append_sheet(wb, sheet([
  ['Costs', 'FY2024'],
  ['Rent', 50],
  ['Utilities', 30],
  ['Facilities subtotal', n(80, 'SUM(B2:B3)')],
  ['Travel', 20],
  ['Total costs', n(180, 'SUM(B2:B5)')],
]), 'Double Count');

XLSX.writeFile(wb, path.join(out, 'validation_cases.xlsx'));

// Qualified labels ("Reported …", "(including COGS)"), one-column statements, a cash-flow summary that
// repeats the balance-sheet cash, and a transaction list. Defects:
//  - total costs (including COGS) stated 905, lines add up to 925 (understated by 20)
//  - operating income 295 = revenue − the wrong total (overstated by 20); net income inherits it
//  - balance sheet: liabilities and equity 640 vs assets 660
//  - cash flow: net change stated 70, flows give 55; closing 160 = 90 + 70; balance sheet cash 140
//  - transactions: "Sales" add up to 1,190 vs revenue 1,200; cost of sales has no transactions
const q = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(q, sheet([
  ['Example Ltd — Income Statement', 'FY2025 (USD)'],
  ['Line Item', 'Amount'],
  ['Revenue', 1200],
  ['Cost of sales', 600],
  ['Salaries', 200],
  ['Rent', 75],
  ['Other operating expenses', 50],
  ['Reported total costs (including COGS)', 905],
  ['Reported operating income', 295],
  ['Interest expense', 15],
  ['Income tax expense', 60],
  ['Reported net income', 220],
]), 'Income Statement');
XLSX.utils.book_append_sheet(q, sheet([
  ['Example Ltd — Balance Sheet', 'As of 31 Dec 2025 (USD)'],
  ['Line Item', 'Amount'],
  ['Cash and cash equivalents', 140],
  ['Receivables', 220],
  ['Equipment', 300],
  ['Reported total assets', 660],
  ['Payables', 240],
  ['Loans', 150],
  ['Reported total liabilities', 390],
  ['Share capital', 200],
  ['Retained earnings', 50],
  ['Reported total equity', 250],
  ['Reported total liabilities and equity', 640],
]), 'Balance Sheet');
XLSX.utils.book_append_sheet(q, sheet([
  ['Example Ltd — Cash Flow', 'FY2025 (USD)'],
  ['Line Item', 'Amount'],
  ['Net cash from operating activities', 160],
  ['Net cash used in investing activities', -125],
  ['Net cash from financing activities', 20],
  ['Reported net increase in cash', 70],
  ['Cash at beginning of year', 90],
  ['Reported cash at end of year', 160],
  ['Cash at end of year per Balance Sheet', 140],
]), 'Cash Flow');
XLSX.utils.book_append_sheet(q, sheet([
  ['Ref', 'Date', 'Category', 'Memo', 'Amount (USD)'],
  ['A1', '2025-02-01', 'Sales', 'Invoices', 590],
  ['A2', '2025-08-01', 'Sales', 'Invoices', 600],
  ['A3', '2025-03-01', 'Salaries', 'Staff', 200],
  ['A4', '2025-04-01', 'Rent', 'Office', 75],
  ['A5', '2025-05-01', 'Other operating expenses', 'Misc', 50],
  ['A6', '2025-06-01', 'Interest expense', 'Loan', 15],
  ['A7', '2025-12-01', 'Income tax expense', 'Tax', 60],
]), 'Transactions');
XLSX.writeFile(q, path.join(out, 'qualified_statements.xlsx'));

// A clean workbook: every relationship holds, so no check may fail.
const ok = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(ok, sheet([
  ['Line item', 'FY2023', 'FY2024'],
  ['Revenue', 2500.5, 2710.25],
  ['Cost of sales', 1500.25, 1610.1],
  ['Gross profit', n(1000.25, 'B2-B3'), n(1100.15, 'C2-C3')],
  ['Selling', 300.1, 320.2],
  ['Administrative', 200.2, 210.3],
  ['Total operating expenses', n(500.3, 'SUM(B5:B6)'), n(530.5, 'SUM(C5:C6)')],
  ['Operating income', n(499.95, 'B4-B7'), n(569.65, 'C4-C7')],
  ['Net income', 380, 430.4],
]), 'Income Statement');
XLSX.writeFile(ok, path.join(out, 'clean_statement.xlsx'));

// CSV with normalisation cases: parentheses, currency, thousands separators, a percent sign,
// a trailing minus, Indian grouping, and two invalid figures ("12..5", "1,23,4").
fs.writeFileSync(path.join(out, 'normalisation_cases.csv'), [
  'Item,Amount,Share',
  'Refund,"(1,250.50)",2%',
  'Fee,$300,1.5%',
  'Grant,"12,34,567",3%',
  'Adjustment,75-,0%',
  'Typo,12..5,1%',
  'Bad grouping,"1,23,4",1%',
].join('\n') + '\n');
console.log('fixtures written to', out);
