"""Tests for server/finproc.py, the Python value validator.

Run:  .venv/bin/python -m unittest discover -s test -p "test_*.py" -v
The cross-language tests also need the Rust verifier (cargo build --release in verifier/);
they are skipped, with a message, when it is not built.
"""

import json
import os
import random
import subprocess
import sys
import unittest
from decimal import ROUND_HALF_EVEN, Decimal

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))
import finproc

FIX = os.path.join(ROOT, "test", "fixtures")
RUST = os.environ.get(
    "QRS_VERIFIER", os.path.join(ROOT, "verifier", "target", "release", "qrs-verify")
)
D = Decimal


def rust(payload):
    out = subprocess.run(
        [RUST],
        input=json.dumps(payload).encode(),
        capture_output=True,
        timeout=30,
        check=True,
    )
    return json.loads(out.stdout)


class Normalisation(unittest.TestCase):
    def check(self, raw, expected):
        self.assertEqual(
            finproc.normalize_number(raw),
            (None if expected is None else D(expected), None),
            raw,
        )

    def test_formats(self):
        for raw, exp in [
            ("1,234.50", "1234.50"),
            ("(1,250.50)", "-1250.50"),
            ("$300", "300"),
            ("-1,000", "-1000"),
            ("−42", "-42"),
            ("75-", "-75"),
            ("12%", "12"),
            ("1.2m", "1200000"),
            ("3.5 bn", "3500000000"),
            ("12k", "12000"),
            ("USD 1,000", "1000"),
            ("12,34,567", "1234567"),
            ("0.1", "0.1"),
            (".5", ".5"),
            ("1e3", "1000"),
            (1500, "1500"),
            (0.1, "0.1"),
            (" ", None),
            ("", None),
            (None, None),
        ]:
            self.check(raw, exp)

    def test_floats_keep_their_shortest_decimal(self):
        # repr(0.1 + 0.2) is 0.30000000000000004: the validator keeps exactly what the cell holds
        self.assertEqual(
            finproc.normalize_number(0.1 + 0.2)[0], D("0.30000000000000004")
        )
        self.assertEqual(finproc.normalize_number(2710.25)[0], D("2710.25"))

    def test_invalid_figures_are_not_numbers(self):
        for raw in ["1,2O0", "12..5", "1,23,4", "1.2.3", "12,3456"]:
            value, problem = finproc.normalize_number(raw)
            self.assertIsNone(value, raw)
            self.assertIsNotNone(problem, raw)
            self.assertTrue(finproc.looks_numeric(raw), raw)

    def test_labels_and_periods_do_not_look_numeric(self):
        for raw in [
            "Revenue",
            "FY2024",
            "Q3 2025",
            "Note 12",
            "Total operating expenses",
        ]:
            self.assertFalse(finproc.looks_numeric(raw), raw)

    def test_bool_and_non_finite(self):
        self.assertEqual(finproc.normalize_number(True), (None, None))
        self.assertIsNone(finproc.normalize_number(float("nan"))[0])


class Formulas(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(
            finproc.parse_formula("=SUM(B2:B4)"),
            ("sum", [(1, 1, 1), (2, 1, 1), (3, 1, 1)]),
        )
        self.assertEqual(
            finproc.parse_formula("=SUM($B$2,C3)"), ("sum", [(1, 1, 1), (2, 2, 1)])
        )
        self.assertEqual(
            finproc.parse_formula("=B2-B3+C4"),
            ("linear", [(1, 1, 1), (2, 1, -1), (3, 2, 1)]),
        )
        self.assertEqual(finproc.parse_formula("=B2*B3"), (None, None))
        self.assertEqual(finproc.parse_formula("=Other!B2+B3"), (None, None))

    def grid(self, rows, formulas):
        return finproc.Grid("S", rows, formulas)

    def test_recompute_in_dependency_order(self):
        # B4 saves a stale 999; B5 = B1 - B4 saved 70 is consistent with the true B4 = 30
        g = self.grid(
            [[100], [10], [20], [999], [70]], {(3, 0): "=SUM(A2:A3)", (4, 0): "=A1-A4"}
        )
        issues = []
        res = {r["ref"]: r for r in finproc.recompute_formulas(g, issues)}
        self.assertFalse(res["S!A4"]["ok"])
        self.assertEqual(res["S!A4"]["recomputed"], "30")
        self.assertTrue(res["S!A5"]["ok"])
        self.assertEqual([i["ref"] for i in issues], ["S!A4"])

    def test_sum_ignores_text_and_blank_counts_as_zero(self):
        g = self.grid([["n/a"], [None], [5], [5]], {(3, 0): "=SUM(A1:A3)"})
        res = finproc.recompute_formulas(g, [])
        self.assertTrue(res[0]["ok"])

    def test_error_operand_is_not_recomputed(self):
        g = self.grid([["#DIV/0!"], [5], [5]], {(2, 0): "=SUM(A1:A2)"})
        self.assertEqual(finproc.recompute_formulas(g, []), [])

    def test_circular_reference_is_not_recomputed(self):
        g = self.grid([[1], [2]], {(0, 0): "=A2", (1, 0): "=A1"})
        self.assertEqual(finproc.recompute_formulas(g, []), [])

    def test_decimal_sums_are_exact(self):
        g = self.grid([[0.1], [0.2], [0.3]], {(2, 0): "=SUM(A1:A2)"})
        res = finproc.recompute_formulas(g, [])
        self.assertEqual(res[0]["recomputed"], "0.3")
        self.assertTrue(res[0]["ok"])


class Fixtures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases = finproc.process(os.path.join(FIX, "validation_cases.xlsx"))
        cls.clean = finproc.process(os.path.join(FIX, "clean_statement.xlsx"))
        cls.csv = finproc.process(os.path.join(FIX, "normalisation_cases.csv"))

    def refs(self, result, kind):
        return sorted(i["ref"] for i in result["issues"] if i["type"] == kind)

    def test_each_planted_defect_found_once(self):
        self.assertTrue(self.cases["available"], self.cases.get("reason"))
        self.assertEqual(
            self.refs(self.cases, "error_value"), ["'Income Statement'!C11"]
        )
        self.assertEqual(
            self.refs(self.cases, "invalid_number"), ["'Income Statement'!B12"]
        )
        self.assertEqual(
            self.refs(self.cases, "number_as_text"), ["'Income Statement'!C12"]
        )
        self.assertEqual(
            self.refs(self.cases, "missing_value"), ["'Income Statement'!C7"]
        )
        self.assertEqual(
            self.refs(self.cases, "formula_result_mismatch"), ["'Income Statement'!C8"]
        )
        self.assertEqual(
            self.refs(self.cases, "sum_includes_subtotal"), ["'Double Count'!B6"]
        )

    def test_stale_result_message_gives_direction(self):
        msg = next(
            i["message"]
            for i in self.cases["issues"]
            if i["type"] == "formula_result_mismatch"
        )
        self.assertIn("shows 999", msg)
        self.assertIn("give 120 (879 higher)", msg)

    def test_clean_file_has_no_issues(self):
        self.assertEqual(self.clean["issues"], [])
        self.assertTrue(all(f["ok"] for f in self.clean["formulas"]))
        self.assertEqual(len(self.clean["formulas"]), 6)

    def test_margins_exact(self):
        m = {(x["metric"], x["period"]): x["value"] for x in self.clean["metrics"]}
        self.assertEqual(m[("net_margin", "FY2024")], "15.8805")
        self.assertEqual(
            m[("gross_margin", "FY2023")], "40.002"
        )  # 1000.25 / 2500.5 = 0.400019996 → 40.0020
        expected = (D("569.65") / D("2710.25") * 100).quantize(
            D("0.0001"), rounding=ROUND_HALF_EVEN
        )
        self.assertEqual(D(m[("operating_margin", "FY2024")]), expected)

    def test_csv_invalid_values(self):
        self.assertEqual(self.refs(self.csv, "invalid_number"), ["CSV!B6", "CSV!B7"])
        self.assertEqual(
            self.refs(self.csv, "number_as_text"), []
        )  # text is normal in CSV

    def test_unsupported_and_unreadable_files(self):
        self.assertFalse(finproc.process(os.path.join(FIX, "make.js"))["available"])
        bad = os.path.join(FIX, "_not_a_workbook.xlsx")
        with open(bad, "w") as fh:
            fh.write("not a zip")
        try:
            r = finproc.process(bad)
            self.assertFalse(r["available"])
            self.assertIn("could not read", r["reason"])
        finally:
            os.remove(bad)


@unittest.skipUnless(os.path.exists(RUST), f"Rust verifier not built at {RUST}")
class PythonAgreesWithRust(unittest.TestCase):
    """The same calculations done by both components must give identical results."""

    def test_fixture_formulas(self):
        for name in ("validation_cases.xlsx", "clean_statement.xlsx"):
            py = finproc.process(os.path.join(FIX, name))
            r = rust(
                {
                    "cmd": "statements",
                    "python_formulas": [
                        {
                            "ref": f["ref"],
                            "operands": f["operands"],
                            "recomputed": f["recomputed"],
                        }
                        for f in py["formulas"]
                    ],
                }
            )
            self.assertEqual(len(r["python_formulas"]), len(py["formulas"]))
            self.assertTrue(
                all(x["agree"] for x in r["python_formulas"]), r["python_formulas"]
            )

    def test_random_sums_and_margins(self):
        rnd = random.Random(20261203)
        formulas, blocks, expected = [], [], {}
        for i in range(300):
            ops = [
                {
                    "ref": f"S!A{k}",
                    "value": str(
                        D(rnd.randint(-(10**9), 10**9)) / D(10 ** rnd.randint(0, 6))
                    ),
                    "sign": rnd.choice([1, -1]),
                }
                for k in range(rnd.randint(1, 12))
            ]
            total = sum((D(o["value"]) * o["sign"] for o in ops), D(0))
            formulas.append(
                {"ref": f"S!B{i}", "operands": ops, "recomputed": finproc.dstr(total)}
            )
            rev = D(rnd.randint(1, 10**8)) / 100
            ni = D(rnd.randint(-(10**7), 10**7)) / 100
            blocks.append(
                {
                    "name": f"B{i}",
                    "rows": [
                        {
                            "label": "Revenue",
                            "cells": [
                                {
                                    "col": 1,
                                    "value": float(rev) if i % 2 else str(rev),
                                    "ref": f"B{i}!B2",
                                }
                            ],
                        },
                        {
                            "label": "Net income",
                            "cells": [{"col": 1, "value": str(ni), "ref": f"B{i}!B3"}],
                        },
                    ],
                }
            )
            expected[f"B{i}!B3"] = (ni / rev * 100).quantize(
                D("0.0001"), rounding=ROUND_HALF_EVEN
            )
        r = rust({"cmd": "statements", "python_formulas": formulas, "blocks": blocks})
        self.assertEqual(sum(1 for x in r["python_formulas"] if x["agree"]), 300)
        got = {
            m["numerator_ref"]: D(str(m["value"]))
            for m in r["margins"]
            if m["metric"] == "net_margin"
        }
        self.assertEqual(len(got), 300)
        for ref, exp in expected.items():
            self.assertEqual(got[ref], exp, ref)

    def test_rust_rejects_a_wrong_python_result(self):
        r = rust(
            {
                "cmd": "statements",
                "python_formulas": [
                    {
                        "ref": "S!B1",
                        "operands": [{"value": "0.1"}, {"value": "0.2"}],
                        "recomputed": "0.30000000000000004",
                    }
                ],
            }
        )
        self.assertFalse(r["python_formulas"][0]["agree"])


if __name__ == "__main__":
    unittest.main()
