// Audit Rules & Methodology, served at GET /api/rules.
// Every rule here describes code that runs in audit.js, sources.js, confidence.js, outcomes.js,
// parsers.js or expr.js. Numbers are read from those modules' constants where they exist,
// so this description cannot drift from the implementation.
const { RULES } = require('./confidence');
const { FACT_STRENGTH, precisionTol } = require('./audit');
const fs = require('fs');
const V = require('./verify');
const { OCR_LOW } = require('./parsers');

const pct = (x) => `${Math.round(x * 100)}%`;
const S = FACT_STRENGTH, W = RULES.weights, P = RULES.penalties, C = RULES.caps;

// installed state of the two independent components, so the panel never claims a check that cannot run
function componentStatus() {
  const rustBuilt = fs.existsSync(V.RUST_BIN);
  let py = false;
  try { require('child_process').execFileSync(V.PYTHON, ['-c', 'import openpyxl'], { stdio: 'ignore', timeout: 5000 }); py = true; } catch {}
  return { rust: rustBuilt ? 'implemented' : 'unavailable', python: py ? 'implemented' : 'limited', rustNote: rustBuilt ? '' : ' Not built on this server, so it is not running.', pyNote: py ? '' : ' openpyxl is not installed on this server, so only CSV files are validated.' };
}
const fmtN = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 6 });

function about() {
  const L = require('./llm');
  const P = require('./confidence').RULES.penalties;
  return [
    { title: 'Workflow', items: [
      'You ask a question in chat and, optionally, attach documents. "Load demo case" does this for you with four synthetic documents.',
      'One AI model writes a structured analysis: facts with exact source locations, calculations, claims, conflicts, missing information and a recommendation.',
      'Deterministic code then audits it: it re-reads every cited cell, page and line, recomputes every calculation, confirms or rejects each conflict, tests each claim, and decides the verdict. The model is never asked to check itself.',
      'The result is saved as an append-only decision record with a machine-readable JSON trace. Later you can record the actual outcome; it is compared with the recommendation and added to the track record.',
    ] },
    { title: 'Architecture', items: [
      'Node.js server (Express) with SQLite storage (node:sqlite). The browser app is plain JavaScript, with three.js for the 3D views.',
      'Python (server/finproc.py) validates spreadsheet and CSV values; Python with Tesseract reads scans (server/ocr.py).',
      'Rust (verifier/, binary qrs-verify) independently recomputes calculations with exact decimals and checks that the report is consistent.',
      `Each model call has a ${Math.round(L.ATTEMPT_MS / 1000)} s limit and the whole model step at most ${Math.round(L.TOTAL_MS / 1000)} s (one retry if time allows). Every run ends with a result or a clear error with Retry; it never waits forever.`,
    ] },
    { title: 'Model and APIs', items: [
      `One OpenAI-compatible chat-completions model, configured on the server (model id: "${L.MODEL}"). There are no other AI models and no user API keys.`,
      'The model returns JSON only. Its self-reported confidence is ignored; evidence support is a fixed rule-based score from the audit, and history adjustments come only from recorded outcomes.',
      'The model is not retrained by outcomes or feedback.',
    ] },
    { title: 'What is stored', items: [
      'Per workspace (a random key kept in your browser; there are no accounts): uploaded files and their extracted text, chat messages, decision records with audit and trace, forecast outcomes, decision outcomes and the history log.',
      'Data stays on this server in its data folder. "Erase all workspace data" deletes it; deleting a decision removes it and its outcomes.',
      'The model provider receives the question, the conversation so far, the extracted text of the files and a short summary of earlier decisions in the workspace.',
    ] },
    { title: 'Known limitations', items: [
      'The audit checks that figures match the documents and that the arithmetic and rules hold. It cannot tell whether a document itself is genuine or complete.',
      'Figures typed in chat are traced to your words but not verified against a document.',
      'Conflicts are confirmed by recomputation, but the audit cannot decide which source is right; it reports the conflict as unresolved.',
      `Evidence support is a rule-based score (e.g. −${P.contradiction_high} for an unresolved high-severity contradiction, −${P.missing_high} per high-materiality gap). It is not a probability that the conclusion is correct.`,
      'The model can still misread a question or miss a document. The audit catches unsupported figures and claims, not every reasoning error.',
      'Results are informational, not financial, credit, tax or legal advice. The demo case is synthetic.',
    ] },
  ];
}

function methodology() {
  const K = componentStatus();
  return {
    about: about(),
    principle: 'The QRS model writes the analysis. It is never asked to check its own work. Every check below is ordinary code that re-reads your files and re-does the arithmetic, so the same inputs always give the same audit result.',
    statuses: {
      implemented: 'Runs on every analysis.',
      limited: 'Runs, but only covers part of what the name suggests. The limit is stated.',
      unavailable: 'Not built. Listed so you know it is not being checked.',
    },
    categories: [
      {
        id: 'evidence', title: 'Evidence Verification',
        summary: 'Is each figure QRS used really in your files or your messages?',
        rules: [
          { name: 'Source re-reading', status: 'implemented',
            purpose: 'Checks that every figure QRS extracted actually appears at the place it cites.',
            method: 'QRS must cite a spreadsheet cell or range (e.g. Sheet1!C14, or a sum over a column) or a document page and line. The audit opens that exact location in the parsed file and compares the number. A figure that matches is "verified". If the number is found elsewhere in the same file, it is "verified (weak)" and the corrected location is shown.',
            fails: 'A different number at the cited place is a mismatch: QRS misread the source. This counts as proven wrong, not merely unverified.' },
          { name: 'Source references', status: 'implemented',
            purpose: 'Shows exactly where each figure came from.',
            method: 'Each fact keeps its file, cell(s) or page/line and the surrounding text. Click a fact in the report or graph to open the file with the cell or line highlighted.',
            fails: null },
          { name: 'Scanned documents (OCR)', status: 'implemented',
            purpose: 'Lets scanned PDFs and photos be checked too.',
            method: `Pages without a text layer are read by Tesseract OCR. A figure matched on a scanned page is marked "verified (OCR)" and given less weight (${S.verified_ocr} instead of 1), because the scan itself could be misread. Lines recognised below ${OCR_LOW}% confidence are flagged.`,
            fails: 'A file that cannot be read makes every figure from it unverifiable, and it is listed as high-materiality missing information.' },
          { name: 'User-stated figures', status: 'implemented',
            purpose: 'Separates figures you typed from figures backed by a document.',
            method: 'A figure attributed to you must appear in one of your chat messages. If it does, it is traceable but marked "user-stated": it is not independently verified.',
            fails: 'If the number is not in any of your messages, it is treated as having no source.' },
          { name: 'Unsupported figures and claims', status: 'implemented',
            purpose: 'Finds figures and claims with no evidence behind them.',
            method: 'Facts with no source, a missing file, or a bad locator are flagged. Facts from the model\'s general knowledge are treated as assumptions. Every number in the written answer is also scanned. Any number not linked to a fact, calculation, prediction or your input is reported as an "untraced figure".',
            fails: 'An untraced figure is not proven wrong. It simply cannot be checked.' },
        ],
      },
      {
        id: 'calculation', title: 'Calculation Verification',
        summary: 'Does the arithmetic really give the stated result?',
        rules: [
          { name: 'Independent recalculation', status: 'implemented',
            purpose: 'Re-does every calculation QRS reports, such as totals, growth rates, margins and ratios.',
            method: 'QRS must write each calculation as a formula over fact IDs (e.g. (F2 − F1) / F1 × 100). A restricted evaluator recomputes it using the values found in the source, not the values QRS claimed. It supports + − × ÷ ^ %, comparisons, and abs, sqrt, ln, log10, exp, pow, min, max, sum, avg and round. It runs no other code.',
            fails: `A stated result may differ from the exact recomputation by at most one unit of its own last digit: half a unit is ordinary rounding, and up to one unit is noted as a rounding slip. A whole number's trailing zeros count as rounding only beyond four significant digits (for example ${fmtN(14.24)} allows ±${fmtN(2 * precisionTol(14.24))}, ${fmtN(812000)} allows ±${fmtN(2 * precisionTol(812000))}, ${fmtN(3830000)} allows ±${fmtN(2 * precisionTol(3830000))}). There is no percentage allowance. Anything larger is a calculation error, and the audit classifies its cause: wrong inputs, a ×100 percent/ratio slip, a thousand/million scale slip, a wrong sign, a formula that adds the wrong items, or plain arithmetic.` },
          { name: 'Exact-decimal cross-check (Rust)', status: K.rust,
            purpose: 'Re-checks the finished audit with separately written code that uses exact decimal arithmetic instead of binary floating point.',
            method: `A separate program (qrs-verify) re-evaluates every formula from the source values with exact decimals (18 decimal places, half-even rounding for division), re-decides each status with the rule above, and compares the result with the audit. It also checks that every reference in the report points at something that exists, that verified facts have a source location, that the summary counts match the lists, that each finding belongs to exactly one category, and that the verdict follows from the findings.${K.rustNote}`,
            fails: 'A disagreement becomes a high-severity finding and the verdict cannot be Supported. If the program is missing or fails, the audit says it did not run; it never reports a cross-check that did not happen.' },
          { name: 'Totals and accounting identities in your files', status: 'implemented',
            purpose: 'Checks that the source documents add up on their own.',
            method: 'Rows labelled "total" are compared with the sum of their component lines (revenue, results, ratios and other totals are never counted as components). Standard identities are checked when their lines are present: gross profit, operating income, net income, assets = liabilities + equity, and closing balance = opening + deposits − withdrawals. Cash-flow statements are reconciled: operating + investing + financing cash flows (+ exchange-rate effect) = net change in cash, and opening cash + net change = closing cash. Every total is re-added with exact decimals by the Rust cross-check. Quantity × price = amount is checked in transaction tables, and running balances on bank statements line by line. A failure caused only by another failed line is linked to it and counted once.',
            fails: 'A failure means the document is internally inconsistent. This is reported as a contradiction in the source, not as a QRS error.' },
          { name: 'Spreadsheet and CSV value validation (Python)', status: K.python,
            purpose: 'Finds values in your files that are not usable numbers, before any figure is verified against them.',
            method: `A Python validator (finproc.py) reads the original file and normalises every value with exact decimals (currency signs, thousands separators, parentheses or trailing minus for negatives, percent signs, k/m/bn). It reports spreadsheet errors such as #DIV/0! (never read as numbers), text that looks like a figure but is invalid, numbers stored as text, blank cells in a statement row that has figures for other periods, saved formula results that no longer match their cells, and sums that count a subtotal together with its own lines. Its formula results and margins are compared with the Rust cross-check.${K.pyNote}`,
            fails: 'Each problem is listed as a source integrity finding with the cell. Numbers stored as text are informational.' },
          { name: 'Calculations with unverified inputs', status: 'implemented',
            purpose: 'Avoids calling a result verified when only its arithmetic is.',
            method: 'If the formula reproduces the result but some inputs are not verified against a source, the status is "arithmetic verified" and it gets half credit in the evidence score.',
            fails: null },
          { name: 'Formulas QRS did not write down', status: 'unavailable',
            purpose: null,
            method: 'Calculations done "in QRS\'s head" without a recorded formula cannot be recomputed. Their results show up as untraced figures instead.',
            fails: null },
        ],
      },
      {
        id: 'contradiction', title: 'Contradiction Detection',
        summary: 'Do the sources, figures, calculations and conclusion agree with each other?',
        rules: [
          { name: 'Source vs analysis', status: 'implemented',
            purpose: 'Catches figures QRS misread.',
            method: 'Raised whenever source re-reading finds a different number at the cited location.',
            fails: 'High severity, and confirmed: the source itself shows the difference.' },
          { name: 'Conflicting sources', status: 'implemented',
            purpose: 'Finds the same metric for the same period reported differently in two places.',
            method: 'Facts are grouped by metric and period, across files and across the sheets of one workbook. Values that differ by more than the rounding of the less precise figure (half a unit of its last digit) are flagged with both locations, the direction and the size of the gap.',
            fails: 'High severity. The audit does not decide which source is right.' },
          { name: 'Rule checks written in the analysis', status: 'implemented',
            purpose: 'Evaluates rules such as "total = sum of parts" or "net income agrees across sources" with recomputed values.',
            method: 'An equality allows only the rounding of the figures compared, unless the rule states its own tolerance; a stated tolerance is shown with the result. A rule that restates a discrepancy already listed is marked as the same finding, not a second one.',
            fails: 'A violated rule is a medium-severity finding.' },
          { name: 'Calculation vs claim', status: 'implemented',
            purpose: 'Flags stated results that recalculation does not reproduce.',
            method: 'Raised by independent recalculation.',
            fails: 'High severity, confirmed.' },
          { name: 'Claims and conclusion vs evidence', status: 'implemented',
            purpose: 'Tests whether conclusions follow from the recomputed figures.',
            method: 'Claims can carry a rule (e.g. margin ≥ 12%). The audit evaluates that rule with recomputed values. It also follows the chain of facts and calculations behind the conclusion.',
            fails: 'If the rule fails and all its inputs are verified, the claim is "contradicted" (proven false). If the rule fails but its inputs are not verified, it is only "unverified". This is a failed verification, not proof. A claim built on erroneous evidence is "undermined".' },
          { name: 'Confirmed vs potential issues', status: 'implemented',
            purpose: 'Keeps proven errors apart from things that only need review.',
            method: 'Each finding records whether it is established (backed by the source or arithmetic) or not. Contradictions have high, medium or info severity. Statistical outliers in a column use a robust z-score above 6 and need at least 8 values. They are info only and never lower the verdict.',
            fails: null },
          { name: 'Meaning of non-numeric statements', status: 'limited',
            purpose: null,
            method: 'Wording such as "demand is weakening" is judged only through the figures it cites and its optional rule. The meaning of the words themselves is not checked.',
            fails: null },
        ],
      },
      {
        id: 'missing', title: 'Missing Information',
        summary: 'What is missing that could change the conclusion?',
        rules: [
          { name: 'Gaps reported by the analysis', status: 'implemented',
            purpose: 'Records what QRS says it would need.',
            method: 'QRS must list missing information with a materiality (high, medium or low). These are kept and labelled as coming from the analysis.',
            fails: null },
          { name: 'Gaps found by the audit', status: 'implemented',
            purpose: 'Adds gaps QRS did not mention.',
            method: 'The audit adds facts with no verifiable source, unreadable or partly read files (including low-confidence OCR), claims with no verifiable support, and columns with missing or duplicate records.',
            fails: null },
          { name: 'Effect on reliability', status: 'implemented',
            purpose: 'Makes gaps count.',
            method: `Each high-materiality gap lowers the evidence score by ${P.missing_high} points and each medium gap by ${P.missing_medium} (at most ${C.missing_medium} counted). Any high gap stops a "Supported" verdict. If the only evidence is figures you stated, a high gap gives "Insufficient Evidence".`,
            fails: null },
        ],
      },
      {
        id: 'assumption', title: 'Assumption Analysis',
        summary: 'What is the conclusion taking for granted?',
        rules: [
          { name: 'Stated assumptions', status: 'implemented',
            purpose: 'Makes the analysis\'s assumptions visible.',
            method: 'QRS must list its assumptions with an impact rating. The audit records which claims and predictions use each one.',
            fails: null },
          { name: 'Hidden assumptions', status: 'implemented',
            purpose: 'Finds assumptions QRS did not admit to.',
            method: 'Figures taken from general knowledge, and unit scales (e.g. "in thousands") not stated on the source page, are added as audit-found assumptions.',
            fails: null },
          { name: 'Unverified dependencies', status: 'implemented',
            purpose: 'Shows when a conclusion rests on something unproven.',
            method: 'Each item the conclusion depends on is listed with its status. The audit sorts every element into supported, uncertain, unverifiable or proven false. Forecasts are always "forward-looking" until an outcome is reported.',
            fails: null },
        ],
      },
      {
        id: 'confidence', title: 'Confidence Assessment',
        summary: 'How much should you trust this result, and why?',
        rules: [
          { name: 'Effect of the audit on the recommendation', status: 'implemented',
            purpose: 'States whether the audit confirmed, qualified or overrode what the analysis recommended.',
            method: 'Supported: confirmed. Partially Supported: qualified, unless the recommendation is to approve or decline while an unresolved conflict in the evidence or a high-materiality gap remains; then it is not supported and the final status is manual review. Insufficient Evidence or Contradicted: an approve/decline call is not supported (manual review); a deferral is confirmed. Every finding behind the result is listed.',
            fails: 'The analysis text is never edited; the final status after the audit is shown next to it.' },
          { name: 'Verdict', status: 'implemented',
            purpose: 'One plain answer about the conclusion.',
            method: '"Contradicted" if anything the conclusion depends on is shown to be wrong, or its own rule fails. "Insufficient Evidence" if nothing behind it could be verified or traced. "Supported" if every input traces to a source or your input, every calculation reproduces, and there are no relevant contradictions, high gaps or untraced figures. Otherwise "Partially Supported", with the reasons listed.',
            fails: null },
          { name: 'Recommendations resting on assumptions', status: K.rust,
            purpose: 'Keeps advice from being labelled fully verified when it depends on the future or on major assumptions.',
            method: `A conclusion of type "recommendation" cannot be Supported while it depends on forward-looking items or on any high-impact assumption. The cross-check lowers it to Partially Supported and lists what it rests on.${K.rustNote}`,
            fails: null },
          { name: 'Report consistency', status: K.rust,
            purpose: 'Makes sure the report you read agrees with itself.',
            method: `After the audit, the cross-check confirms that the counts shown (facts, calculations, errors, findings, gaps) equal the lists they summarise, that every calculation error is listed as a finding, that each finding has exactly one category (calculation error, reporting discrepancy, source contradiction, evidence mismatch, unsupported claim, rule violation, duplicate, user assertion, missing evidence), and that every reference resolves.${K.rustNote}`,
            fails: 'Any inconsistency is listed in the report under the cross-check.' },
          { name: 'Evidence support score', status: 'implemented',
            purpose: 'Rates the quality of the evidence behind this decision.',
            method: `A fixed formula, 0–100, shown in 5-point steps: fact verification ×${W.fact_verification}, calculation verification ×${W.calculation_verification}, traceability ×${W.traceability}. Fact weights: verified 1, OCR ${S.verified_ocr}, weak ${S.verified_weak}, user-stated ${S.user_provided}, general knowledge ${S.model_knowledge}, unverified 0. Points are taken off for each high contradiction (−${P.contradiction_high}), other contradiction (−${P.contradiction_medium}), source inconsistency (−${P.source_inconsistency}, max ${C.source_inconsistency}), high gap (−${P.missing_high}), medium gap (−${P.missing_medium}, max ${C.missing_medium}), high-impact assumption (−${P.assumption_high}), medium assumption (−${P.assumption_medium}) and untraced figure (−${P.untraced_figure}, max ${C.untraced_figure}). Levels: ${RULES.levels.map(([t, l]) => `${l} ≥ ${t}`).join(', ')}. A Contradicted verdict caps it at Weak.`,
            fails: 'If no evidence can be checked, no score is shown ("Not estimable"). No number is invented.' },
          { name: 'Evidence vs track record', status: 'implemented',
            purpose: 'Keeps "how good is this evidence" apart from "how often has this engine been right".',
            method: 'The evidence score uses only this decision\'s audit. Historical reliability uses only reported outcomes and is shown separately. History can lower the stated level, but it can never raise it above what the evidence supports.',
            fails: null },
          { name: 'QRS\'s own confidence', status: 'unavailable',
            purpose: null,
            method: 'Deliberately not used. QRS is never asked how confident it is, and nothing it says about its certainty affects the score.',
            fails: null },
        ],
      },
      {
        id: 'outcome', title: 'Outcome Evaluation',
        summary: 'Were past forecasts right, and what does that change?',
        rules: [
          { name: 'Recording actual outcomes', status: 'implemented',
            purpose: 'Compares forecasts with what really happened.',
            method: 'Tell the chat the actual figure (e.g. "D3 FY2025 revenue came in at $10.9m"), optionally citing an uploaded file. A figure found in a file is "document-verified". A figure stated in chat is "user-reported". A file that disagrees makes it "disputed", which is kept but excluded from statistics. A figure not found in your message or a file is rejected. Outcomes are stored as new records. The original decision is never edited.',
            fails: null },
          { name: 'Hit or miss', status: 'implemented',
            purpose: 'Decides whether a forecast was right.',
            method: `${RULES.hit_definition} The percentage error, the direction versus the baseline, and what the audit-corrected forecast would have scored are also recorded.`,
            fails: 'For a miss, the audit lists the errors from the original audit that explain it ("established") separately from possible causes such as assumptions or unverified inputs.' },
          { name: 'Track record and future confidence', status: 'implemented',
            purpose: 'Uses verified results to calibrate new decisions.',
            method: `Hit rate uses a Beta(1,1) prior, with a 90% interval and average error. Calibration needs at least ${RULES.min_history} usable outcomes for similar forecasts. If the estimated hit rate is below 50%, the confidence level drops one step. Forecast ranges are widened by the 80th-percentile past error, and shifted for systematic bias once there are 5 or more outcomes.`,
            fails: 'With fewer outcomes, no calibration is applied, and the panel says so.' },
          { name: 'Decision outcomes (approve / decline / review)', status: 'implemented',
            purpose: 'Checks whether a recommendation turned out right, and why not.',
            method: 'After a decision, you record whether the outcome went well or badly. The recommendation is labelled: correct, false positive (went ahead, outcome bad), false negative (declined, outcome good), unsupported conclusion (an approve/decline call the audit had not found fully supported, and the outcome went against it) or deferred (sent to review, not scored). For errors, the audit flags that existed before the outcome are listed as candidate causes.',
            fails: `The record is append-only; a later report for the same decision replaces the earlier one in the statistics. With at least ${RULES.min_history} scored decisions in a category and an estimated accuracy below 50% (Beta(1,1)), new decisions in that category get their evidence support lowered one level.` },
          { name: 'Retraining the QRS model', status: 'unavailable',
            purpose: null,
            method: 'Outcomes do not retrain or change the QRS model. They only adjust the audit\'s confidence statistics.',
            fails: null },
          { name: 'Fetching actual results automatically', status: 'unavailable',
            purpose: null,
            method: 'Actual figures must be reported in chat or uploaded. QRS does not look them up from external or live data sources.',
            fails: null },
        ],
      },
    ],
  };
}

module.exports = { methodology };
