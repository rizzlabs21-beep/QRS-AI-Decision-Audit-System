# QRS — AI Decision Audit System

QRS is a self-auditing financial decision engine. You ask a financial question in chat and attach your documents: statements, spreadsheets, reports or scanned pages. A single AI model writes a structured analysis. Deterministic code then audits that analysis independently. It re-reads every cited source, recomputes every calculation and applies fixed accounting rules. You get a verdict, an evidence score and an interactive evidence graph, plus a full machine-readable trace.

The audit never asks the model to check itself. Every audit result comes from code that you can read in [`server/`](server).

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

## Features

**Input: chat and file upload only**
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
  - duplicate records, missing values and extreme values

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
- Gives one of four verdicts: **Supported**, **Partially Supported**, **Contradicted** or **Insufficient Evidence**.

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
├── samples/
│   ├── make.js         Generates the fictional sample documents
│   └── files/          Generated sample documents (with deliberate defects)
├── test/
│   ├── audit.test.js   Deterministic audit and confidence tests (no AI model needed)
│   └── demo.js         End-to-end run against a live server and model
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
- An OpenAI-compatible chat completions endpoint and API key.

---

## Installation

```bash
git clone https://github.com/rizzlabs21-beep/QRS-AI-Decision-Audit-System.git
cd QRS-AI-Decision-Audit-System
npm install
```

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
| `POST /api/chat` | `{ text, file_ids?, chat_id? }` → `{ job, chat_id }` |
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

These are stated honestly, and the in-app **Audit rules** panel lists them too:

- Calculations the model did not write down as a formula cannot be recomputed.
- The meaning of non-numeric statements is checked only to a limited extent.
- Actual outcomes are not fetched automatically. You report them in chat or upload them.
- The model is never retrained. Outcomes adjust only the confidence calibration.
- OCR lines recognised below 70% confidence are flagged, and the file is marked as only partly read. Figures read by OCR are verified with a lower strength than figures from text or spreadsheet cells.
