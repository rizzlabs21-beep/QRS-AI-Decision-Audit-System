# QRS — AI Decision Audit System

QRS is a self-auditing financial decision engine. You ask a financial question in chat and attach your documents: statements, spreadsheets, reports or scanned pages. A single AI model writes a structured analysis. Deterministic code then audits that analysis independently. It re-reads every cited source, recomputes every calculation and applies fixed accounting rules. You get a verdict, an evidence score and an interactive evidence graph, plus a full machine-readable trace.

The audit never asks the model to check itself. Every audit result comes from code that you can read in [`server/`](server). Two independent components re-check that code: a **Python** validator for spreadsheet and CSV values, and a **Rust** verifier that recomputes everything with exact decimal arithmetic.

> **Disclaimer:** QRS provides AI-generated financial analysis for informational and educational purposes only. It is not personalized financial, investment, tax or legal advice.

---

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Technology stack](#technology-stack)
- [Project structure](#project-structure)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [Running](#running)
- [Testing](#testing)
- [Sample files](#sample-files)
- [HTTP API](#http-api)
- [Data and privacy](#data-and-privacy)
- [Limitations](#limitations)

---

## Quick demo (for judges)

1. Open the app. No sign-in or upload is needed.
2. Click **Load demo case** (header, or the button in an empty chat). A guided walkthrough starts: the question types itself into the composer (3 s), the live analysis is narrated stage by stage with the real counts, and then each part of the result is highlighted with captions built from that result. **Skip** (or Esc) ends it at any time; **Back / Next** (or the arrow keys) move between steps; hovering the card pauses it. If a demo result already exists, you can replay the walkthrough instantly instead of running again.
   Without the walkthrough: It attaches four **synthetic** documents from [`samples/demo/`](samples/demo) and asks whether the fictional applicant should get a small-business loan.
3. After about 20–30 seconds the audit report opens. Look at:
   - **What the audit changed**: the analysis recommendation, the final status after the audit, and the findings behind it.
   - **Conflicting evidence**: $18,000 × 12 = $216,000 from bank statements vs $120,000 on the tax return, confirmed by recomputation, with how it was handled.
   - **Evidence and sources**: each item's type (observed / extracted / user-entered / inferred), source file, document date, line and excerpt.
   - **Missing information** with its effect on the score and verdict; **Confidence assessment** with how the score is produced; **Policy constraints and limitations**; **Error attribution and unresolved questions**.
4. **View JSON** or **Download audit record** exports the full decision trace as JSON.
5. Under **Actual outcome**, record what happened (went well / went badly). The comparison, error label (correct, false positive, false negative, unsupported conclusion, deferred) and **What updated** appear immediately; the sidebar track record changes.
6. **How it works** (header) explains the architecture, model, storage and limitations.

Everything produced from the demo is labelled *synthetic demo data*.

## Features

**Input: chat, file upload, and the outcome form**
- File types:
  - PDF, including scanned PDFs read with OCR
  - images (PNG, JPG, TIFF, WebP, BMP), read with OCR
  - spreadsheets (`.xlsx`, `.xlsm`, `.xls`, `.ods`)
  - CSV/TSV
  - Word (`.docx`)
  - text (`.txt`, `.md`, `.json`)
- Up to 25 MB per file.
- Each file is checked for integrity when it is uploaded:
  - totals against their components
  - accounting identities
  - margins
  - running balances
  - cash-flow reconciliation (operating + investing + financing = net change; opening + change = closing; closing cash = balance-sheet cash)
  - duplicate records, missing values and extreme values
  - spreadsheet error values, invalid numbers, numbers stored as text, stale formula results, sums that count a subtotal twice (Python)
  - transaction lists summed by category and tied to the matching statement lines (Python)
  - errors carried into later lines (e.g. net income built on an overstated operating income) are reported with their root cause, not counted twice

**Independent audit**
- Checks every extracted figure against the cited spreadsheet cell, PDF page or message text. A figure can be verified, verified from OCR, mismatched or untraceable.
- Recomputes every stated formula from the source values, not the values the model claimed.
- Analyses statement structure without relying on a fixed layout. It:
  - identifies line items, subtotals and totals
  - keeps revenue, results, parent totals and duplicates out of component sums
  - tells apart COGS, operating expenses, total expenses, operating income, interest, tax and net income
- Detects conflicts between sources, across files and across sheets of the same workbook. It reports the direction and size of each gap.
- Keeps these finding types separate:
  - arithmetic errors and definition errors
  - source contradictions
  - missing information
  - assumptions, both stated by the model and added by the audit
  - duplicates
- Accepts a stated result only within one unit of its own last digit (no percentage allowance), and compares sources and rule equalities within the rounding of the figures compared.
- Gives one of four verdicts: **Supported**, **Partially Supported**, **Contradicted** or **Insufficient Evidence**.

**Independent cross-check (Rust)**
- Re-evaluates every formula from the source values with exact decimals and re-decides its status.
- Confirms that every reference resolves, that the summary counts match the lists, that each finding has exactly one category, and that the verdict follows from the findings.
- A disagreement becomes a finding and blocks a Supported verdict. A recommendation that rests on forward-looking items or high-impact assumptions is never Supported.
- If a component is not installed, the audit says it did not run; it never reports a check that did not happen.

**Scoring kept separate**
- **Evidence support score** (0–100) is computed from:
  - fact support, calculation support and traceability
  - explicit penalties for contradictions, gaps and assumptions
- The model's own confidence is **not** used.
- **Historical reliability** is computed from recorded outcomes of past forecasts. It uses a Beta(1,1) prior and needs at least 3 outcomes. Forecast ranges are widened using past errors.
- Outcomes are recorded only from what you report in chat or upload. Each outcome is marked document-verified, user-reported, disputed or untraced. The model is never retrained.

**Interface**
- Separate chats, each with its own decisions and inspector panel.
- A step-by-step processing view with a 3D visual (three.js) for each stage: Sources → QRS analysis → Independent audit → Final verdict.
- An interactive evidence graph (3D, with a 2D fallback) linking sources, facts, calculations, contradictions and the conclusion.
- Readable and raw JSON traces, plus a downloadable Markdown audit report for every decision.
- An **Audit rules** panel. It is generated from the engine's own constants, so it always matches the code.
- Decisions are append-only. Corrections and outcomes are stored as separate records, and you can explicitly delete a decision.

---

## How it works

```
your message + files
        │
        ▼
 1. Context     files parsed (OCR for scans), integrity checks, chat history
 2. Model       one AI model returns a structured JSON analysis
                (facts with citations, formulas, constraints, assumptions, gaps, conclusion)
 3. Outcomes    reported actual figures are matched to earlier forecasts
 4. Audit       deterministic: source re-reading, recomputation, statement rules,
                cross-source conflicts, verdict
 5. Confidence  evidence score + historical reliability (kept separate)
 6. Record      decision, trace and evidence graph stored (append-only)
```

Analyses run as background jobs. The browser polls `/api/jobs/:id`, and if the page is reloaded it rejoins the running job.

---

## Technology stack

| Layer | Technology |
|---|---|
| Server | Node.js (CommonJS), Express 5, Multer (uploads) |
| Storage | SQLite via the built-in `node:sqlite` module |
| Document parsing | SheetJS `xlsx`, `pdfjs-dist`, `mammoth` (Word), `papaparse` (CSV) |
| OCR | Python 3 script calling Tesseract and Poppler `pdftoppm` |
| Value validation | Python 3 (`decimal`, `csv`, `openpyxl`) in `server/finproc.py` |
| Exact cross-check | Rust (`verifier/`, binary `qrs-verify`, only dependency `serde_json`) |
| AI model | Any OpenAI-compatible `/chat/completions` endpoint with JSON output |
| Front end | Plain HTML/CSS/JavaScript (ES modules), three.js, Cytoscape.js, marked, DOMPurify |
| Tests | Plain Node.js scripts (`assert`) |

The front end has no build step. The vendor libraries are served straight from `node_modules` by the server.

---

## Project structure

```
.
├── server/
│   ├── index.js        Express app, HTTP API, background jobs, static files
│   ├── engine.js       Orchestration: context → model → outcomes → audit → confidence → record
│   ├── llm.js          The single AI model client (OpenAI-compatible)
│   ├── parsers.js      File parsing (xlsx, PDF, CSV, Word, text, images) and OCR hand-off
│   ├── ocr.py          Tesseract + pdftoppm OCR with per-line confidence
│   ├── finproc.py      Python value validation and normalisation for spreadsheets and CSV
│   ├── verify.js       Bridge to the Python validator and the Rust verifier
│   ├── sources.js      Upload integrity checks
│   ├── statements.js   Layout-independent financial statement rules
│   ├── expr.js         Safe formula evaluator used for recomputation
│   ├── audit.js        Independent audit and verdict
│   ├── confidence.js   Evidence score and historical reliability
│   ├── outcomes.js     Matching reported outcomes to past forecasts
│   ├── graph.js        Evidence graph builder
│   ├── report.js       Markdown audit report
│   ├── rules.js        Audit Rules & Methodology text, generated from engine constants
│   └── db.js           SQLite schema, migrations and queries
├── public/
│   ├── index.html      Single-page interface
│   ├── app.js          Front-end logic
│   ├── scene3d.js      three.js stage scenes and 3D evidence graph
│   └── styles.css      Styles
├── verifier/            Rust crate qrs-verifier (binary qrs-verify)
│   └── src/
│       ├── decimal.rs  Exact decimal arithmetic (i128, 18 decimals, checked, half-even)
│       ├── expr.rs     Independent formula evaluator
│       ├── audit.rs    Report re-check: calculations, references, counts, categories, verdict
│       ├── statements.rs  Totals, balance-sheet and cash-flow reconciliation, margins
│       ├── json.rs, lib.rs, main.rs
├── samples/
│   ├── make.js         Generates the fictional sample documents
│   └── files/          Generated sample documents (with deliberate defects)
├── test/
│   ├── audit.test.js   Deterministic audit and confidence tests (no AI model needed)
│   ├── verify.test.js  Accuracy fixes and Python/Rust integration tests
│   ├── test_finproc.py Python validator tests, including Python-vs-Rust comparisons
│   ├── demo.js         End-to-end run against a live server and model
│   └── fixtures/       Generated test workbooks with planted defects (make.js)
├── requirements.txt    Python dependencies (openpyxl)
├── .env.example        Configuration template (placeholders only)
├── package.json
└── package-lock.json
```

When the server first runs it creates `data/`, which holds the SQLite database and uploaded files. This folder is not part of the repository.

---

## Requirements

- **Node.js 22.13 or newer**, for the built-in `node:sqlite` module. The project was developed and tested on Node.js 24.
- **npm**.
- **For OCR of scanned PDFs and images** (optional; everything else works without it):
  - Python 3
  - Tesseract OCR (tested with 5.3)
  - Poppler utilities (`pdftoppm`)

  ```bash
  # Debian / Ubuntu
  sudo apt install python3 tesseract-ocr poppler-utils
  # macOS (Homebrew)
  brew install python tesseract poppler
  ```
- **Python 3.10+ with `openpyxl`** for spreadsheet value validation (CSV files work with the standard library alone).
- **Rust 1.75+ (cargo)** to build the exact-decimal verifier.
- An OpenAI-compatible chat completions endpoint and API key.

Python and Rust are optional at runtime: without them the main audit still runs, and each report states which independent check did not run.

---

## Installation

```bash
git clone https://github.com/rizzlabs21-beep/QRS-AI-Decision-Audit-System.git
cd QRS-AI-Decision-Audit-System
npm install

# Python validator (uses .venv/bin/python automatically when present)
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# Rust verifier (the server runs verifier/target/release/qrs-verify)
cargo build --release --manifest-path verifier/Cargo.toml
```

Optional overrides: `QRS_PYTHON` (Python interpreter) and `QRS_VERIFIER` (path to the `qrs-verify` binary).

---

## Configuration

The server reads its settings from environment variables. You never enter API keys in the browser.

| Variable | Required | Default | Description |
|---|---|---|---|
| `LLM_URL` | yes | — | Base URL of an OpenAI-compatible API. The server calls `<LLM_URL>/chat/completions`. |
| `LLM_API_KEY` | usually | — | Sent as `Authorization: Bearer <key>`. |
| `LLM_MODEL` | yes for most providers | `free` | Model name. It must support `response_format: {"type":"json_object"}`. |
| `PORT` | no | `3000` | HTTP port. |
| `DATA_DIR` | no | `./data` | Where the database and uploads are stored. |
| `LLM_ATTEMPT_TIMEOUT_MS` | no | `150000` | Time limit for one model request, including reading the whole response. |
| `LLM_TOTAL_TIMEOUT_MS` | no | `240000` | Time limit for the model step including one retry. Each run ends after this plus 45 s at most, with a stored error and a Retry button. |

Copy the template and fill in your own values:

```bash
cp .env.example .env
```

`.env` is ignored by git. If `LLM_URL` is not set, the interface shows "QRS model not configured" and analyses cannot run. File uploads and integrity checks still work.

---

## Running

```bash
node --env-file=.env server/index.js
# or, with variables already exported in your shell:
node server/index.js
```

Then open <http://localhost:3000>.

There are no accounts. Each browser creates a random workspace key, which is stored in `localStorage` and sent in the `x-workspace` header. The server stores only a hash of that key. Anyone who has the key can see that workspace.

---

## Testing

**Deterministic tests.** These need no AI model or network access:

```bash
node test/audit.test.js
```

They cover:
- source verification, recomputation and statement rules (totals, identities, definition errors, duplicates)
- conflicts between sources
- OCR-confidence handling
- the evidence score, reliability statistics and calibration

**Accuracy and integration tests** (need the Rust verifier built and the Python requirements installed):

```bash
node test/verify.test.js                                   # JS ↔ Python ↔ Rust integration
node test/workflow.test.js                                 # demo case, conflicts, audit effect, outcomes, model time limits
.venv/bin/python -m unittest discover -s test -p "test_*.py" -v   # Python validator, Python vs Rust
cargo test --manifest-path verifier/Cargo.toml             # Rust unit tests
```

They cover the stated-precision rule (shared by JavaScript and Rust), incorrect totals, missing and invalid values, spreadsheet error cells, stale formula results, contradictory sources, balance-sheet and cash-flow reconciliation, errors carried into later lines, transaction detail, report consistency, verdict safeguards, edge cases (division by zero, very large and very small values) and the behaviour when Python or Rust is missing. The Python tests also compare Python and Rust results on 300 randomly generated sums and margins.

**Lint:**

```bash
cargo clippy --all-targets --manifest-path verifier/Cargo.toml -- -D warnings
cargo fmt --check --manifest-path verifier/Cargo.toml
.venv/bin/pip install ruff && .venv/bin/ruff check server/finproc.py test/test_finproc.py
```

To regenerate the test workbooks: `node test/fixtures/make.js`.

**End-to-end demonstration.** This needs a running server with a configured model. It creates a fresh workspace, uploads the sample files, asks several questions and prints what the application produced:

```bash
node server/index.js &        # in another terminal
node test/demo.js             # optional: node test/demo.js http://localhost:3000
```

**Syntax checks** for the front end:

```bash
node --check public/app.js
node --check --input-type=module < public/scene3d.js
```

---

## Sample files

`samples/files/` holds **fictional** documents for "Northwind Components", which is not a real company. They contain deliberate defects, so you can watch the audit find them:

| File | Planted problem |
|---|---|
| `northwind_financials_FY2022-2024.xlsx` | FY2024 total operating expenses typed as 2,830, while the components sum to 2,930 |
| `northwind_annual_report_FY2024.pdf` | FY2024 net income 812, against 786 in the workbook |
| `expenses_Q1_2025.csv` | One duplicate record, one missing amount and one extreme value |
| `trading_history_2025.csv` | One row where Quantity × Price ≠ Amount |
| `scanned_bank_statement_Mar2025.pdf` | Scanned pages with no text layer, so OCR is required |
| `bank_statement_photo.png` | An image that requires OCR |
| `blank_scan.pdf` | No readable text |

To regenerate them (requires the `pdfkit` dev dependency):

```bash
node samples/make.js
```

---

## HTTP API

All workspace routes need an `x-workspace` header.

| Method & path | Purpose |
|---|---|
| `POST /api/files` · `GET /api/files` | Upload files (multipart field `files`) · list files |
| `GET /api/files/:id/preview` · `DELETE /api/files/:id` | Preview the parsed content · remove a file |
| `GET /api/chats` | List chats with their decisions |
| `GET /api/messages?chat=<id>` | Get the messages of one chat |
| `POST /api/chat` | `{ text, file_ids?, chat_id?, retry_of? }` → `{ job, chat_id, deadline_ms }` (`retry_of` re-runs an earlier question) |
| `POST /api/demo` | Adds the synthetic demo documents and starts the demo analysis in a new chat |
| `POST /api/decisions/:id/outcome` | `{ actual: "favorable"|"unfavorable", note?, prediction_id?, actual_value? }` → comparison, error label, what updated |
| `GET /api/track-record` | Decision outcome statistics (correct, false positive/negative, unsupported, deferred) |
| `GET /api/jobs/:id` · `GET /api/jobs/active` | Poll a job · find the workspace's running job |
| `GET /api/decisions` · `GET /api/decisions/:id` | List decisions · get one decision |
| `DELETE /api/decisions/:id` | Delete one decision (`409` while an analysis is running) |
| `GET /api/decisions/:id/trace.json` | Machine-readable trace |
| `GET /api/decisions/:id/report.md` | Markdown audit report |
| `GET /api/reliability` | Historical reliability statistics |
| `POST /api/workspace/erase` | Erase all data in the workspace |
| `GET /api/engine` · `GET /api/rules` | Engine status · audit rules and methodology |

---

## Data and privacy

- Uploaded files and the database stay on the server in `DATA_DIR`. The AI model receives the extracted text and table content of the attached files.
- `.gitignore` excludes `data/`, `.env` files, logs and `node_modules/`.
- The page loads `https://bash.tv/bash/v1.js`, a preview-integration script for the Bash.tv platform where this project was built. The app works without it.

---

## Limitations

These are stated honestly, and the in-app **How it works** panel lists them too:

- Calculations the model did not write down as a formula cannot be recomputed.
- The meaning of non-numeric statements is checked only to a limited extent.
- Actual outcomes are not fetched automatically. You enter them in the outcome form, in chat, or upload them.
- The audit can confirm that two sources conflict; it cannot decide which one is right, so conflicts stay unresolved until better evidence is supplied.
- A deferred decision (manual review) is recorded in the track record but not scored as right or wrong. Decision outcomes adjust future confidence only after 3 scored decisions in a category.
- The model's recommendation stance (approve / decline / defer) is labelled by the model; decisions made before that field existed are read from the conclusion wording.
- The model is never retrained. Outcomes adjust only the confidence calibration.
- OCR lines recognised below 70% confidence are flagged, and the file is marked as only partly read. Figures read by OCR are verified with a lower strength than figures from text or spreadsheet cells.
