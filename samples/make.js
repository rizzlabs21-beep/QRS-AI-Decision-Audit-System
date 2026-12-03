// Generates FICTIONAL test documents for exercising the engine. "Northwind Components" is not a real company.
// Deliberate defects (for testing the audit):
//  - income statement: FY2024 "Total operating expenses" hard-coded to 2,830 (components sum to 2,930)
//  - annual report PDF states FY2024 net income 812 vs 786 in the spreadsheet
//  - expenses CSV: one duplicate record, one missing amount, one extreme value
//  - trades CSV: one record where Quantity × Price ≠ Amount
//  - scanned PDF: no text layer
const XLSX = require('xlsx');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, 'files');
fs.mkdirSync(out, { recursive: true });

// ---------- workbook ----------
const wb = XLSX.utils.book_new();
const is = [
  ['Northwind Components Ltd — Income Statement (USD thousands)', '', '', ''],
  ['', 'FY2022', 'FY2023', 'FY2024'],
  ['Revenue', 8420, 9310, 10240],
  ['Cost of sales', 5050, 5490, 6150],
  ['Gross profit', 3370, 3820, 4090],
  ['', '', '', ''],
  ['Operating expenses', '', '', ''],
  ['Selling and marketing', 1120, 1240, 1390],
  ['General and administrative', 760, 810, 880],
  ['Research and development', 540, 600, 660],
  ['Total operating expenses', 2420, 2650, 2830],
  ['', '', '', ''],
  ['Operating income', 950, 1170, 1160],
  ['Interest expense', 180, 170, 165],
  ['Income before tax', 770, 1000, 995],
  ['Income tax', 162, 210, 209],
  ['Net income', 608, 790, 786],
];
const ws1 = XLSX.utils.aoa_to_sheet(is);
// real formulas with cached values, except the deliberately hard-coded FY2024 opex total
ws1['B5'].f = 'B3-B4'; ws1['C5'].f = 'C3-C4'; ws1['D5'].f = 'D3-D4';
ws1['B11'].f = 'SUM(B8:B10)'; ws1['C11'].f = 'SUM(C8:C10)';
ws1['B17'].f = 'B15-B16'; ws1['C17'].f = 'C15-C16'; ws1['D17'].f = 'D15-D16';
XLSX.utils.book_append_sheet(wb, ws1, 'Income Statement');
const bs = [
  ['Northwind Components Ltd — Balance Sheet (USD thousands)', '', ''],
  ['', 'FY2023', 'FY2024'],
  ['Current assets', '', ''],
  ['Cash and equivalents', 1150, 1040],
  ['Accounts receivable', 1420, 1710],
  ['Inventory', 980, 1260],
  ['Total current assets', 3550, 4010],
  ['Property, plant and equipment', 2900, 3050],
  ['Intangible assets', 450, 420],
  ['Total assets', 6900, 7480],
  ['', '', ''],
  ['Current liabilities', '', ''],
  ['Accounts payable', 860, 1020],
  ['Short-term debt', 400, 650],
  ['Accrued liabilities', 290, 310],
  ['Total current liabilities', 1550, 1980],
  ['Long-term debt', 2100, 1900],
  ['Total liabilities', 3650, 3880],
  ['', '', ''],
  ['Equity', '', ''],
  ['Share capital', 1200, 1200],
  ['Retained earnings', 2050, 2400],
  ['Total equity', 3250, 3600],
  ['Total liabilities and equity', 6900, 7480],
];
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(bs), 'Balance Sheet');
XLSX.writeFile(wb, path.join(out, 'northwind_financials_FY2022-2024.xlsx'));

// ---------- annual report PDF ----------
function pdf(file, pages) {
  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  doc.pipe(fs.createWriteStream(path.join(out, file)));
  pages.forEach((draw, i) => { if (i) doc.addPage(); draw(doc); });
  doc.end();
}
const row = (doc, label, vals, y) => {
  doc.fontSize(10).text(label, 56, y, { width: 260 });
  vals.forEach((v, i) => doc.text(v, 330 + i * 90, y, { width: 80, align: 'right' }));
};
pdf('northwind_annual_report_FY2024.pdf', [
  (doc) => {
    doc.fontSize(18).text('Northwind Components Ltd');
    doc.fontSize(12).text('Annual Report FY2024 (fictional sample company)');
    doc.moveDown().fontSize(10).text('All amounts in USD thousands unless stated otherwise.');
    doc.moveDown().fontSize(13).text('Financial highlights');
    let y = doc.y + 8;
    row(doc, '', ['FY2023', 'FY2024'], y);
    [['Revenue', '9,310', '10,240'], ['Gross profit', '3,820', '4,090'], ['Operating income', '1,170', '1,160'], ['Net income', '790', '812'], ['Cash from operations', '960', '1,050'], ['Capital expenditure', '(380)', '(420)']].forEach((r, i) => row(doc, r[0], r.slice(1), y + 18 * (i + 1)));
    doc.y = y + 140;
    doc.fontSize(10).text('Revenue grew on stronger demand for industrial sensor assemblies. Gross margin narrowed as component costs rose during the second half of the year.', 56, doc.y, { width: 480 });
  },
  (doc) => {
    doc.fontSize(13).text('Outlook and risks');
    doc.moveDown().fontSize(10).text('Management expects FY2025 revenue growth of 8% to 10%, assuming stable input costs and no loss of major customers.', { width: 480 });
    doc.moveDown().text('The largest customer accounted for 31% of FY2024 revenue. The company has a revolving credit facility of 1,500 with covenant net debt to EBITDA below 2.5x.', { width: 480 });
    doc.moveDown().text('Depreciation and amortisation for FY2024 was 410.', { width: 480 });
  },
  (doc) => {
    doc.fontSize(13).text('Cash flow summary');
    let y = doc.y + 10;
    row(doc, '', ['FY2023', 'FY2024'], y);
    [['Cash from operations', '960', '1,050'], ['Capital expenditure', '(380)', '(420)'], ['Free cash flow', '580', '630'], ['Dividends paid', '(150)', '(200)'], ['Net debt repayment', '(250)', '(50)']].forEach((r, i) => row(doc, r[0], r.slice(1), y + 18 * (i + 1)));
  },
]);

// blank scan: an image-only page with no recognisable text at all (must be reported as unreadable)
pdf('blank_scan.pdf', [(doc) => { for (let i = 0; i < 20; i++) doc.rect(56, 80 + i * 30, 300 + (i % 4) * 40, 10).fill('#888'); }]);

// ---------- expenses CSV ----------
const cats = [['Travel', 'Skyline Air'], ['Meals', 'Corner Bistro'], ['Software', 'CloudSuite'], ['Office', 'PaperCo'], ['Travel', 'MetroCab'], ['Training', 'LearnHub']];
const emps = ['A. Patel', 'J. Moreno', 'K. Osei', 'L. Chen', 'R. Novak'];
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const lines = [['Date', 'Employee', 'Category', 'Vendor', 'Amount', 'Currency']];
for (let i = 0; i < 48; i++) {
  const m = 1 + Math.floor(i / 16), d = 1 + ((i * 7) % 28);
  const [c, v] = cats[Math.floor(rnd() * cats.length)];
  const base = { Travel: 420, Meals: 65, Software: 240, Office: 90, Training: 350 }[c];
  const amt = (base * (0.6 + rnd() * 0.8)).toFixed(2);
  lines.push([`2025-0${m}-${String(d).padStart(2, '0')}`, emps[Math.floor(rnd() * emps.length)], c, v, amt, 'USD']);
}
lines[12][4] = '18500.00'; // extreme value
lines[20][4] = ''; // missing amount
lines.push([...lines[30]]); // duplicate
fs.writeFileSync(path.join(out, 'expenses_Q1_2025.csv'), lines.map((r) => r.join(',')).join('\n'));

// ---------- trades CSV ----------
const tick = [['MSFT', 410], ['AAPL', 190], ['NVDA', 120], ['XOM', 112]];
const tl = [['Date', 'Ticker', 'Side', 'Quantity', 'Price', 'Amount', 'Fees']];
for (let i = 0; i < 30; i++) {
  const [t, p0] = tick[i % 4];
  const price = +(p0 * (0.92 + rnd() * 0.16)).toFixed(2);
  const qty = 10 * (1 + Math.floor(rnd() * 8));
  const side = i % 3 === 2 ? 'SELL' : 'BUY';
  tl.push([`2025-0${1 + Math.floor(i / 10)}-${String(2 + (i % 10) * 2).padStart(2, '0')}`, t, side, qty, price.toFixed(2), (qty * price).toFixed(2), '1.00']);
}
tl[17][5] = (Number(tl[17][5]) + 900).toFixed(2); // deliberate amount error
fs.writeFileSync(path.join(out, 'trading_history_2025.csv'), tl.map((r) => r.join(',')).join('\n'));
console.log('written to', out);

// ---------- scanned bank statement: rendered to an image, so the PDF has NO text layer ----------
const { execSync } = require('child_process');
const tmpPdf = path.join(out, '_statement_text.pdf');
const st = new PDFDocument({ size: 'A4', margin: 56 });
const done = new Promise((r) => st.pipe(fs.createWriteStream(tmpPdf)).on('finish', r));
st.fontSize(16).text('Harbor Community Bank');
st.fontSize(11).text('Business Checking Statement (fictional sample)');
st.moveDown(0.5).fontSize(10).text('Account holder: Northwind Components Ltd     Account ending 4821');
st.text('Statement period: 01 Mar 2025 to 31 Mar 2025');
st.moveDown().fontSize(12).text('Account summary');
let sy = st.y + 6;
const srow = (label, val, y) => { st.fontSize(10).text(label, 56, y, { width: 280 }); st.text(val, 380, y, { width: 120, align: 'right' }); };
[['Opening balance', '84,250.00'], ['Total deposits', '126,400.00'], ['Total withdrawals', '131,870.50'], ['Closing balance', '78,779.50']].forEach((r, i) => srow(r[0], r[1], sy + i * 18));
st.y = sy + 90;
st.fontSize(12).text('Transactions', 56, st.y);
sy = st.y + 6;
const tx = [['03 Mar', 'Customer receipt - Delta Industrial', '48,000.00', '', '132,250.00'], ['07 Mar', 'Payroll', '', '38,500.00', '93,750.00'], ['12 Mar', 'Supplier payment - Apex Metals', '', '41,200.25', '52,549.75'], ['17 Mar', 'Customer receipt - Orion Systems', '52,400.00', '', '104,949.75'], ['21 Mar', 'Rent - Riverside Estates', '', '9,800.00', '95,149.75'], ['26 Mar', 'Customer receipt - Kestrel Ltd', '26,000.00', '', '121,149.75'], ['28 Mar', 'Supplier payment - Unity Plastics', '', '42,370.25', '78,779.50']];
st.fontSize(9);
['Date', 'Description', 'Deposits', 'Withdrawals', 'Balance'].forEach((hd, i) => st.text(hd, [56, 110, 300, 375, 455][i], sy, { width: [50, 185, 70, 75, 80][i], align: i > 1 ? 'right' : 'left' }));
tx.forEach((r, k) => r.forEach((c, i) => st.text(c, [56, 110, 300, 375, 455][i], sy + 16 * (k + 1), { width: [50, 185, 70, 75, 80][i], align: i > 1 ? 'right' : 'left' })));
st.end();
done.then(() => {
  execSync(`pdftoppm -r 150 -gray -png -singlefile "${tmpPdf}" "${path.join(out, '_scan')}"`);
  const img = path.join(out, '_scan.png');
  const sc = new PDFDocument({ size: 'A4', margin: 0 });
  sc.pipe(fs.createWriteStream(path.join(out, 'scanned_bank_statement_Mar2025.pdf')));
  sc.image(img, 0, 0, { width: 595.28 });
  sc.end();
  fs.copyFileSync(img, path.join(out, 'bank_statement_photo.png'));
  fs.unlinkSync(img); fs.unlinkSync(tmpPdf);
  console.log('scanned statement written');
});
