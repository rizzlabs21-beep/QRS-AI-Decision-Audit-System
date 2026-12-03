#!/usr/bin/env python3
"""Financial table validation for QRS (spreadsheets and CSV).

Usage: finproc.py <file>
Prints one JSON object on stdout.

Works independently of the JavaScript parser, from the original file:

* normalises every cell to an exact Decimal: currency signs and codes, thousands separators
  (Western or Indian grouping), parentheses or trailing minus for negatives, unicode minus,
  percent signs and k / m / bn suffixes;
* reports values the JavaScript parser cannot see:
  - spreadsheet error values (#DIV/0!, #REF! ...), which are not numbers;
  - numbers stored as text;
  - text that looks like a number but is not a valid one ("1,2O0", "12..5", "1,23,4");
  - blank cells inside a statement row that has figures for other periods;
* recomputes SUM formulas and +/- formulas from the referenced cells with Decimal arithmetic
  and compares them with the value the spreadsheet saved (a stale or overwritten result);
* flags SUM ranges that include a subtotal together with that subtotal's own lines;
* computes gross, operating and net margins (percent, 4 decimals, half-even rounding).

openpyxl is used for .xlsx/.xlsm. Without it, spreadsheets are reported as not processed and
CSV files are still handled with the standard library.
"""

import csv
import io
import json
import math
import os
import re
import sys
from decimal import ROUND_HALF_EVEN, Decimal, InvalidOperation, getcontext

getcontext().prec = 40

VERSION = "1.0.0"
ERROR_VALUES = {
    "#DIV/0!",
    "#REF!",
    "#N/A",
    "#VALUE!",
    "#NAME?",
    "#NUM!",
    "#NULL!",
    "#SPILL!",
    "#CALC!",
    "#GETTING_DATA",
}
SCALES = {
    "k": 3,
    "thousand": 3,
    "thousands": 3,
    "m": 6,
    "mm": 6,
    "mn": 6,
    "million": 6,
    "millions": 6,
    "bn": 9,
    "b": 9,
    "billion": 9,
    "billions": 9,
}
CURRENCY = re.compile(
    r"^(usd|eur|gbp|inr|jpy|cad|aud|chf|cny)\s*|\s*(usd|eur|gbp|inr|jpy|cad|aud|chf|cny)$",
    re.IGNORECASE,
)
WESTERN = re.compile(r"^\d{1,3}(,\d{3})+(\.\d+)?$")
INDIAN = re.compile(r"^\d{1,2}(,\d{2})*,\d{3}(\.\d+)?$")
PLAIN = re.compile(r"^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$")
PERIOD = re.compile(
    r"^(fy|cy|q[1-4]|h[12])?\s*'?(19|20)\d{2}\b|\b(fy|cy)\s?(19|20)?\d{2}\b",
    re.IGNORECASE,
)
HUNDRED = Decimal(100)
Q4 = Decimal("0.0001")


def normalize_number(raw):
    """Return (Decimal | None, problem | None). problem is set when the text looks numeric but is invalid."""
    if raw is None or isinstance(raw, bool):
        return None, None
    if isinstance(raw, int):
        return Decimal(raw), None
    if isinstance(raw, float):
        if not math.isfinite(raw):
            return None, "is not a finite number"
        return Decimal(repr(raw)), None  # shortest round-trip text: 0.1 stays 0.1
    s = str(raw).strip().replace("\u00a0", " ")
    if not s:
        return None, None
    neg = False
    if s.startswith("(") and s.endswith(")"):
        neg, s = True, s[1:-1].strip()
    s = CURRENCY.sub("", s).strip()
    s = (
        s.replace("$", "")
        .replace("€", "")
        .replace("£", "")
        .replace("¥", "")
        .replace("₹", "")
        .strip()
    )
    if s and s[0] in "-−–+":
        neg = neg != (s[0] != "+")
        s = s[1:].strip()
    elif s.endswith("-"):
        neg, s = not neg, s[:-1].strip()
    if s.startswith("(") and s.endswith(")"):
        neg, s = not neg, s[1:-1].strip()
    s = CURRENCY.sub("", s).replace("$", "").strip()
    scale = 0
    if s.endswith("%"):
        s = s[:-1].strip()
    m = re.match(r"^(.*?)\s*([a-z]+)$", s, re.IGNORECASE)
    if m and m.group(2).lower() in SCALES and re.search(r"\d", m.group(1)):
        s, scale = m.group(1).strip(), SCALES[m.group(2).lower()]
    s = s.replace(" ", "")
    if "," in s:
        if not (WESTERN.match(s) or INDIAN.match(s)):
            return None, "has a misplaced thousands separator"
        s = s.replace(",", "")
    if not PLAIN.match(s):
        return None, "is not a valid number"
    try:
        d = Decimal(s).scaleb(scale)
    except InvalidOperation:
        return None, "is not a valid number"
    return (-d if neg else d), None


def looks_numeric(text):
    """Text a reader would take for a figure: mostly digits and number punctuation."""
    s = str(text).strip()
    if not s or len(s) > 40 or not re.search(r"\d", s):
        return False
    if PERIOD.search(s) and not re.search(r"[,.]\d", s):
        return False  # "FY2024", "Q3 2025"
    core = re.sub(
        r"(?i)\b(usd|eur|gbp|inr|k|m|mm|mn|bn|million|thousand|billion)\b", "", s
    )
    allowed = sum(ch.isdigit() or ch in ",.()-−–+%$€£¥₹ " for ch in core)
    lookalike = sum(ch in "OoIlSB" for ch in core)  # 1,2O0  1l,500
    digits = sum(ch.isdigit() for ch in core)
    return (
        digits >= 2
        and allowed + lookalike == len(core)
        and (allowed + lookalike) / max(1, len(core)) >= 0.9
    )


def col_letter(i):
    out = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        out = chr(65 + r) + out
    return out


def col_index(letters):
    n = 0
    for ch in letters.upper():
        n = n * 26 + ord(ch) - 64
    return n - 1


def sheet_ref(name):
    return f"'{name}'" if re.search(r"[^A-Za-z0-9_]", name) else name


def is_period(v):
    if isinstance(v, int) and not isinstance(v, bool) and 1900 <= v <= 2100:
        return True
    return (
        isinstance(v, str) and bool(PERIOD.search(v.strip())) and len(v.strip()) <= 40
    )


QUALIFIERS = ("as reported ", "reported ", "stated ", "audited ", "unaudited ")


def core_label(label):
    """A line's name without bracketed notes or words about how it was obtained (same rule as the Rust verifier)."""
    n = re.sub(r"\([^)]*\)", " ", str(label)).lower().replace("&", " and ")
    n = " ".join(re.sub(r"[^0-9a-z]+", " ", n).split())
    for q in QUALIFIERS:
        n = n.removeprefix(q)
    return n


def classify(label):
    """Same label classes as the Rust verifier's margin rules."""
    n = core_label(label)
    if n in (
        "revenue",
        "revenues",
        "total revenue",
        "total revenues",
        "net revenue",
        "net revenues",
        "net sales",
        "sales",
        "turnover",
    ):
        return "revenue"
    if n == "gross profit":
        return "gross_profit"
    if n in (
        "operating income",
        "operating profit",
        "income from operations",
        "operating income loss",
    ):
        return "operating_income"
    if n in (
        "net income",
        "net profit",
        "net earnings",
        "profit for the year",
        "net income loss",
        "profit after tax",
    ):
        return "net_income"
    return None


def group(d):
    """1234567.5 → "1,234,567.5" (for messages)."""
    return format(Decimal(dstr(d)), ",f")


def dstr(d):
    """Plain decimal text without exponent or trailing zeros."""
    if d == d.to_integral_value():
        return str(d.quantize(Decimal(1)))
    return format(d.normalize(), "f")


class Grid:
    """One sheet: displayed values, saved formula results and formulas, all by (row, col)."""

    def __init__(self, name, values, formulas=None):
        self.name = name
        self.values = values  # list of rows; formula cells hold the saved result
        self.formulas = formulas or {}
        self.nrows = len(values)
        self.ncols = max((len(r) for r in values), default=0)

    def get(self, r, c):
        if 0 <= r < self.nrows and 0 <= c < len(self.values[r]):
            return self.values[r][c]
        return None

    def ref(self, r, c):
        return f"{sheet_ref(self.name)}!{col_letter(c)}{r + 1}"


def issue(issues, kind, grid, r, c, value, message, severity="medium"):
    issues.append(
        {
            "type": kind,
            "sheet": grid.name,
            "ref": grid.ref(r, c),
            "row": r + 1,
            "col": col_letter(c),
            "value": None if value is None else str(value),
            "message": message,
            "severity": severity,
        }
    )


def label_of(grid, r):
    for c in range(grid.ncols):
        v = grid.get(r, c)
        if (
            isinstance(v, str)
            and v.strip()
            and normalize_number(v)[0] is None
            and not looks_numeric(v)
        ):
            return c, v.strip()
    return None, None


def scan_cells(grid, issues, spreadsheet):
    """Errors, numbers stored as text and invalid numeric text."""
    stats = {"numeric_cells": 0, "text_numbers": 0}
    for r in range(grid.nrows):
        for c in range(grid.ncols):
            v = grid.get(r, c)
            if isinstance(v, str) and v.strip().upper() in ERROR_VALUES:
                issue(
                    issues,
                    "error_value",
                    grid,
                    r,
                    c,
                    v,
                    f"{grid.ref(r, c)} holds the spreadsheet error {v.strip()}; it is not a number and must not be read as one.",
                    "high",
                )
                continue
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                stats["numeric_cells"] += 1
                continue
            if not isinstance(v, str) or not v.strip():
                continue
            d, problem = normalize_number(v)
            if d is not None and spreadsheet and not is_period(v):
                stats["text_numbers"] += 1
                if looks_numeric(v):
                    issue(
                        issues,
                        "number_as_text",
                        grid,
                        r,
                        c,
                        v,
                        f'{grid.ref(r, c)} is the number {group(d)} stored as text ("{v.strip()}"); spreadsheet formulas may skip it.',
                        "low",
                    )
            elif d is None and looks_numeric(v):
                issue(
                    issues,
                    "invalid_number",
                    grid,
                    r,
                    c,
                    v,
                    f'{grid.ref(r, c)} reads "{v.strip()}", which looks like a figure but {problem or "is not a valid number"}; it was not used as a number.',
                    "high",
                )
    return stats


def statement_regions(grid):
    """Rows under a header that names at least two periods: [(header_row, [period cols], {col: period})]."""
    out = []
    for r in range(grid.nrows):
        row = [grid.get(r, c) for c in range(grid.ncols)]
        cols = [
            c for c, v in enumerate(row) if v is not None and v != "" and is_period(v)
        ]
        nonblank = [v for v in row if v not in (None, "")]
        if len(cols) >= 2 and len(cols) >= len(nonblank) - 1:
            out.append((r, cols, {c: str(row[c]).strip() for c in cols}))
    return out


def missing_in_statements(grid, issues):
    regions = statement_regions(grid)
    for i, (hr, cols, _) in enumerate(regions):
        end = regions[i + 1][0] if i + 1 < len(regions) else grid.nrows
        for r in range(hr + 1, end):
            _, label = label_of(grid, r)
            if not label:
                continue
            present = [
                c for c in cols if normalize_number(grid.get(r, c))[0] is not None
            ]
            if not present or len(present) == len(cols):
                continue
            for c in cols:
                v = grid.get(r, c)
                if c in present or (
                    isinstance(v, str)
                    and v.strip() in ("-", "—", "–", "n/a", "N/A", "nm", "NM")
                ):
                    continue  # a dash or n/a is an explicit "none", not a gap
                if v in (None, "") and normalize_number(v)[1] is None:
                    issue(
                        issues,
                        "missing_value",
                        grid,
                        r,
                        c,
                        None,
                        f'"{label}" has figures for other periods but {grid.ref(r, c)} is blank.',
                        "medium",
                    )


CELL = r"\$?([A-Z]{1,3})\$?(\d+)"
SUM_RE = re.compile(r"^=?\s*SUM\((.*)\)\s*$", re.IGNORECASE)
LINEAR_RE = re.compile(rf"^=?\s*[+-]?\s*{CELL}(\s*[+-]\s*{CELL})*\s*$", re.IGNORECASE)


def expand(arg):
    m = re.fullmatch(rf"\s*{CELL}\s*:\s*{CELL}\s*", arg, re.IGNORECASE)
    if m:
        c1, r1, c2, r2 = (
            col_index(m.group(1)),
            int(m.group(2)) - 1,
            col_index(m.group(3)),
            int(m.group(4)) - 1,
        )
        return [
            (r, c)
            for r in range(min(r1, r2), max(r1, r2) + 1)
            for c in range(min(c1, c2), max(c1, c2) + 1)
        ]
    m = re.fullmatch(rf"\s*{CELL}\s*", arg, re.IGNORECASE)
    if m:
        return [(int(m.group(2)) - 1, col_index(m.group(1)))]
    return None


def parse_formula(f):
    """[(row, col, sign)] for SUM(...) of same-sheet cells and ranges, or a +/- chain of cells; else None."""
    if "!" in f:
        return None, None
    m = SUM_RE.match(f)
    if m:
        cells = []
        for arg in m.group(1).split(","):
            e = expand(arg)
            if e is None:
                return None, None
            cells += [(r, c, 1) for r, c in e]
        return "sum", cells
    if LINEAR_RE.match(f):
        body = f.lstrip("=").replace(" ", "")
        out = []
        for sign, col, row in re.findall(
            r"([+-]?)\$?([A-Z]{1,3})\$?(\d+)", body, re.IGNORECASE
        ):
            out.append((int(row) - 1, col_index(col), -1 if sign == "-" else 1))
        return "linear", out
    return None, None


def recompute_formulas(grid, issues):
    """Recompute formulas in dependency order. A formula that refers to another formula uses that
    formula's recomputed value, so one stale result is reported once, not again in every line below it."""
    results, sum_ranges, memo = [], {}, {}
    parsed = {rc: parse_formula(f) for rc, f in grid.formulas.items()}

    def value_of(rr, cc, depth):
        if (rr, cc) in parsed and parsed[(rr, cc)][1]:
            res = compute((rr, cc), depth + 1)
            return None if res is None else res[0]
        v = grid.get(rr, cc)
        if isinstance(v, str) and v.strip().upper() in ERROR_VALUES:
            return "error"
        if v in (None, ""):
            return Decimal(0)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return normalize_number(v)[0]
        return "text"

    def compute(rc, depth=0):
        if rc in memo:
            return memo[rc]
        memo[rc] = None  # a circular reference resolves to "not recomputable"
        kind, cells = parsed[rc]
        if depth > 200:
            return None
        operands, total = [], Decimal(0)
        for rr, cc, sign in cells:
            d = value_of(rr, cc, depth)
            if d is None or d == "error":
                return None
            if d == "text":
                if kind == "sum":
                    continue  # SUM ignores text, as the spreadsheet does
                return None
            operands.append({"ref": grid.ref(rr, cc), "value": dstr(d), "sign": sign})
            total += d if sign > 0 else -d
        memo[rc] = (total, operands)
        return memo[rc]

    for (r, c), (kind, cells) in parsed.items():
        if not cells:
            continue
        if kind == "sum":
            sum_ranges[(r, c)] = {(rr, cc) for rr, cc, _ in cells}
        res = compute((r, c))
        if res is None:
            continue
        total, operands = res
        f = grid.formulas[(r, c)]
        saved = grid.get(r, c)
        saved_d = (
            normalize_number(saved)[0]
            if isinstance(saved, (int, float)) and not isinstance(saved, bool)
            else None
        )
        # the saved result is a binary double: allow one part in 10^9 of float noise, nothing more
        match = saved_d is not None and abs(saved_d - total) <= max(
            Decimal(1), abs(total)
        ) * Decimal("1e-9")
        results.append(
            {
                "ref": grid.ref(r, c),
                "formula": f if f.startswith("=") else "=" + f,
                "kind": kind,
                "operands": operands,
                "recomputed": dstr(total),
                "saved": None if saved_d is None else dstr(saved_d),
                "ok": bool(match),
            }
        )
        if saved_d is not None and not match:
            diff = saved_d - total
            issue(
                issues,
                "formula_result_mismatch",
                grid,
                r,
                c,
                saved,
                f"{grid.ref(r, c)} ({f if f.startswith('=') else '=' + f}) shows {group(saved_d)}, but its referenced cells give {group(total)} ({group(abs(diff))} {'higher' if diff > 0 else 'lower'}); the saved result is stale or was typed over.",
                "high",
            )
    # a SUM range that contains a subtotal together with that subtotal's own lines
    for outer, cells in sum_ranges.items():
        for inner, inner_cells in sum_ranges.items():
            if inner != outer and inner in cells and inner_cells & cells:
                issue(
                    issues,
                    "sum_includes_subtotal",
                    grid,
                    outer[0],
                    outer[1],
                    None,
                    f"{grid.ref(*outer)} adds the subtotal {grid.ref(*inner)} and also {len(inner_cells & cells)} of the lines inside it, so those lines are counted twice.",
                    "high",
                )
    return results


def margins(grid):
    out = []
    for hr, cols, periods in statement_regions(grid) or [
        (None, list(range(grid.ncols)), {})
    ]:
        rows = {}
        for r in range(0 if hr is None else hr + 1, grid.nrows):
            _, label = label_of(grid, r)
            cls = classify(label) if label else None
            if cls and cls not in rows:
                rows[cls] = r
        if "revenue" not in rows:
            continue
        for metric, cls in (
            ("gross_margin", "gross_profit"),
            ("operating_margin", "operating_income"),
            ("net_margin", "net_income"),
        ):
            if cls not in rows:
                continue
            for c in cols:
                rev = normalize_number(grid.get(rows["revenue"], c))[0]
                num = normalize_number(grid.get(rows[cls], c))[0]
                if rev is None or num is None or rev == 0:
                    continue
                value = (num / rev * HUNDRED).quantize(Q4, rounding=ROUND_HALF_EVEN)
                out.append(
                    {
                        "sheet": grid.name,
                        "metric": metric,
                        "period": periods.get(c),
                        "numerator_ref": grid.ref(rows[cls], c),
                        "revenue_ref": grid.ref(rows["revenue"], c),
                        "value": dstr(value),
                    }
                )
    return out


STOP = {
    "expense",
    "expenses",
    "cost",
    "costs",
    "total",
    "and",
    "of",
    "the",
    "for",
    "net",
    "fees",
}
SYNONYMS = {
    "sales": "revenue",
    "revenues": "revenue",
    "turnover": "revenue",
    "salaries": "payroll",
    "wages": "payroll",
}
CATEGORY_HEADER = re.compile(
    r"\b(category|account|type|classification|line item|gl|ledger)\b", re.IGNORECASE
)
AMOUNT_HEADER = re.compile(
    r"\b(amount|value|total|usd|eur|gbp|inr|net)\b", re.IGNORECASE
)
RESULT_WORDS = re.compile(
    r"\b(total|subtotal|gross|operating income|operating profit|net income|net profit|net loss|ebitda|ebit|margin|before tax)\b"
)


def tokens(label):
    """Words that identify a line, for matching a transaction category to a statement line."""
    n = core_label(label)
    if re.search(r"\bcosts? of\b", n):
        # "cost of sales" is a cost line, not sales: keep it whole
        return frozenset(
            ["cost of"]
            + [w for w in n.split() if w not in STOP and w not in ("cost", "costs")]
        )
    words = [SYNONYMS.get(w, w) for w in n.split()]
    return frozenset(w for w in words if w not in STOP)


def record_table(grid):
    """(header row, category col, amount col, data rows) of a transaction list, or None."""
    for hr in range(min(3, grid.nrows)):
        head = [grid.get(hr, c) for c in range(grid.ncols)]
        texts = [c for c, v in enumerate(head) if isinstance(v, str) and v.strip()]
        if len(texts) < 3:
            continue
        cat = next((c for c in texts if CATEGORY_HEADER.search(head[c])), None)
        amt = next(
            (c for c in texts if AMOUNT_HEADER.search(head[c]) and c != cat), None
        )
        rows = [
            r
            for r in range(hr + 1, grid.nrows)
            if any(grid.get(r, c) not in (None, "") for c in range(grid.ncols))
        ]
        if cat is None or amt is None or len(rows) < 3:
            continue
        numeric = sum(
            1 for r in rows if normalize_number(grid.get(r, amt))[0] is not None
        )
        if numeric >= 0.8 * len(rows):
            return hr, cat, amt, rows
    return None


def first_number(g, r, start):
    for c in range(start, g.ncols):
        v = normalize_number(g.get(r, c))[0]
        if v is not None:
            return c, v
    return None, None


def detail_reconciliation(grids, issues):
    """Sum a transaction list by category (exact decimals) and compare each sum with the statement
    line of the same name in another sheet. Statement lines with no transactions are listed too."""
    out = []
    for tg in grids:
        found = record_table(tg)
        if not found:
            continue
        _, cat, amt, rows = found
        groups = {}
        for r in rows:
            name, v = tg.get(r, cat), normalize_number(tg.get(r, amt))[0]
            if isinstance(name, str) and name.strip() and v is not None:
                groups.setdefault(name.strip(), []).append((tg.ref(r, amt), v))
        matched, sheets = set(), set()
        for name, items in groups.items():
            want = tokens(name)
            if not want:
                continue
            total = sum((v for _, v in items), Decimal(0))
            for g in grids:
                if g is tg:
                    continue
                for r in range(g.nrows):
                    lc, label = label_of(g, r)
                    if (
                        label is None
                        or tokens(label) != want
                        or RESULT_WORDS.search(core_label(label))
                    ):
                        continue
                    c, value = first_number(g, r, lc + 1)
                    if value is None:
                        continue
                    matched.add((g.name, r))
                    sheets.add(g.name)
                    diff = value - total
                    ok = abs(diff) <= Decimal("0.005")
                    out.append(
                        {
                            "category": name,
                            "transactions": len(items),
                            "sum": dstr(total),
                            "operands": [
                                {"ref": ref, "value": dstr(v), "sign": 1}
                                for ref, v in items
                            ],
                            "line_ref": g.ref(r, c),
                            "line_label": label,
                            "line_value": dstr(value),
                            "ok": ok,
                            "difference": dstr(diff),
                        }
                    )
                    if not ok:
                        issue(
                            issues,
                            "detail_mismatch",
                            g,
                            r,
                            c,
                            value,
                            f'{label} at {g.ref(r, c)} is {group(value)}, but the {len(items)} "{name}" transaction(s) in {tg.name} add up to {group(total)} ({group(abs(diff))} {"higher" if diff > 0 else "lower"}).',
                            "high",
                        )
        # statement lines without any transactions, in the sheets the detail list supports
        for g in grids:
            if g.name not in sheets:
                continue
            for r in range(g.nrows):
                lc, label = label_of(g, r)
                if (
                    label is None
                    or (g.name, r) in matched
                    or RESULT_WORDS.search(core_label(label))
                    or not tokens(label)
                ):
                    continue
                c, value = first_number(g, r, lc + 1)
                if value is None:
                    continue
                issue(
                    issues,
                    "no_detail",
                    g,
                    r,
                    c,
                    value,
                    f"{label} ({g.ref(r, c)}, {group(value)}) has no transactions in {tg.name}, so it cannot be traced to detail.",
                    "low",
                )
    return out


def load_xlsx(path):
    import openpyxl

    wf = openpyxl.load_workbook(path, data_only=False, read_only=False)
    wv = openpyxl.load_workbook(path, data_only=True, read_only=False)
    grids = []
    for ws in wf.worksheets:
        wsv = wv[ws.title]
        values, formulas = [], {}
        for r, row in enumerate(ws.iter_rows()):
            out = []
            for c, cell in enumerate(row):
                saved = wsv.cell(row=cell.row, column=cell.column).value
                if cell.data_type == "f" or (
                    isinstance(cell.value, str) and cell.value.startswith("=")
                ):
                    formulas[(r, c)] = str(cell.value)
                    out.append(saved)
                elif cell.data_type == "e":
                    out.append(str(cell.value))
                else:
                    out.append(cell.value)
            values.append(out)
        grids.append(Grid(ws.title, values, formulas))
    return grids


def load_csv(path, delimiter):
    with open(path, "rb") as fh:
        text = fh.read().decode("utf-8", errors="replace").lstrip("\ufeff")
    rows = [
        [c.strip() for c in r]
        for r in csv.reader(io.StringIO(text), delimiter=delimiter)
    ]
    while rows and not any(rows[-1]):
        rows.pop()
    return [Grid("CSV", rows)]


def process(path):
    ext = os.path.splitext(path)[1].lower()
    out = {
        "engine": "finproc",
        "version": VERSION,
        "available": True,
        "sheets": [],
        "issues": [],
        "formulas": [],
        "metrics": [],
    }
    try:
        if ext in (".xlsx", ".xlsm"):
            try:
                grids = load_xlsx(path)
            except ImportError:
                return {
                    **out,
                    "available": False,
                    "reason": "openpyxl is not installed",
                }
            spreadsheet = True
        elif ext in (".csv", ".tsv"):
            grids = load_csv(path, "\t" if ext == ".tsv" else ",")
            spreadsheet = False
        else:
            return {
                **out,
                "available": False,
                "reason": f"{ext or 'this file type'} is not a table format handled here",
            }
    except Exception as e:  # noqa: BLE001 - any unreadable file is reported, never guessed at
        return {**out, "available": False, "reason": f"could not read the file: {e}"}
    for g in grids:
        stats = scan_cells(g, out["issues"], spreadsheet)
        missing_in_statements(g, out["issues"])
        out["formulas"] += recompute_formulas(g, out["issues"])
        out["metrics"] += margins(g)
        out["sheets"].append(
            {
                "name": g.name,
                "rows": g.nrows,
                "cols": g.ncols,
                **stats,
                "formulas": len(g.formulas),
            }
        )
    out["detail"] = detail_reconciliation(grids, out["issues"])
    return out


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"available": False, "reason": "usage: finproc.py <file>"}))
        return 2
    try:
        result = process(sys.argv[1])
    except Exception as e:  # noqa: BLE001 - the server always gets an answer
        result = {
            "engine": "finproc",
            "version": VERSION,
            "available": False,
            "reason": f"validation failed: {type(e).__name__}: {e}",
        }
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
