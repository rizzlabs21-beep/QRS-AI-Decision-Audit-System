//! Statement-level verification from the parsed source tables.
//!
//! * Re-adds every reported total from its component cells with exact decimals and compares
//!   the result with the JavaScript check.
//! * Reconciles accounting relationships with its own label classification:
//!   balance sheet (assets = liabilities + equity) and cash flow (operating + investing +
//!   financing = net change in cash; opening cash + net change (+ exchange effect) = closing cash).
//! * Computes gross, operating and net margins, so they can be compared with the Python figures.
//! * Re-adds the spreadsheet formulas the Python validator recomputed, to compare both engines.

use crate::decimal::{Dec, Rounding};
use crate::json::{dec, gap_text, group, list, num, text};
use serde_json::{json, Value};

fn normalise(label: &str) -> String {
    let n: String = label
        .to_lowercase()
        .replace('&', " and ")
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    n.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The name of a line without bracketed notes or words about how it was obtained:
/// "Reported total assets" → "total assets"; "Revenue (USD)" → "revenue".
pub fn core_label(label: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for ch in label.chars() {
        match ch {
            '(' => depth += 1,
            ')' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    let mut n = normalise(&out);
    for q in [
        "as reported ",
        "reported ",
        "stated ",
        "audited ",
        "unaudited ",
    ] {
        if let Some(rest) = n.strip_prefix(q) {
            n = rest.to_string();
        }
    }
    n
}

/// Line classes used by the reconciliation rules. Labels are compared after lower-casing,
/// replacing punctuation with spaces and removing qualifiers, so "Net cash (used in) investing
/// activities" and "Reported net increase in cash" both match.
pub fn classify(label: &str) -> Option<&'static str> {
    let n = core_label(label);
    // a figure repeated from another statement, e.g. "Cash at end of year per Balance Sheet"
    let refers = ["per", "from", "according to"].iter().any(|p| {
        ["balance sheet", "statement of financial position"]
            .iter()
            .any(|s| n.ends_with(&format!("{p} {s}")) || n.ends_with(&format!("{p} the {s}")))
    });
    if refers && n.contains("cash") {
        return Some("cash_per_balance_sheet");
    }
    let has = |w: &str| n.contains(w);
    let is = |ws: &[&str]| ws.contains(&n.as_str());
    if has("total liabilities and")
        && (has("equity") || has("shareholders") || has("stockholders") || has("capital"))
    {
        return Some("total_le");
    }
    if is(&["total assets"]) {
        return Some("total_assets");
    }
    if is(&["total liabilities"]) {
        return Some("total_liabilities");
    }
    if n.starts_with("total") && has("equity") && !has("liabilities") {
        return Some("total_equity");
    }
    if has("cash") && !has("before") {
        if has("operating activities")
            || is(&[
                "cash from operations",
                "cash flow from operations",
                "net cash from operations",
                "operating cash flow",
            ])
        {
            return Some("cfo");
        }
        if has("investing activities") {
            return Some("cfi");
        }
        if has("financing activities") {
            return Some("cff");
        }
        if has("exchange rate") {
            return Some("fx_effect");
        }
        if n.starts_with("net") && (has("increase") || has("decrease") || has("change")) {
            return Some("net_change_cash");
        }
        if has("beginning of") || has("start of") || n.starts_with("opening") {
            return Some("opening_cash");
        }
        if has("end of") || n.starts_with("closing") {
            return Some("closing_cash");
        }
    }
    if is(&[
        "cash",
        "cash and cash equivalents",
        "cash and equivalents",
        "cash and bank",
        "cash and bank balances",
        "cash at bank",
    ]) {
        return Some("bs_cash");
    }
    if is(&[
        "revenue",
        "revenues",
        "total revenue",
        "total revenues",
        "net revenue",
        "net revenues",
        "net sales",
        "sales",
        "turnover",
    ]) {
        return Some("revenue");
    }
    if is(&["gross profit"]) {
        return Some("gross_profit");
    }
    if is(&[
        "operating income",
        "operating profit",
        "income from operations",
        "operating income loss",
    ]) {
        return Some("operating_income");
    }
    if is(&[
        "net income",
        "net profit",
        "net earnings",
        "profit for the year",
        "net income loss",
        "profit after tax",
    ]) {
        return Some("net_income");
    }
    None
}

#[derive(Clone)]
struct Cell {
    col: String,
    value: Dec,
    reference: String,
    period: Value,
}

struct Row {
    label: String,
    class: Option<&'static str>,
    cells: Vec<Cell>,
}

fn rows_of(block: &Value) -> Vec<Row> {
    list(block, "rows")
        .iter()
        .map(|r| Row {
            label: text(r, "label").to_string(),
            class: classify(text(r, "label")),
            cells: list(r, "cells")
                .iter()
                .filter_map(|c| {
                    Some(Cell {
                        col: c.get("col").map(|x| x.to_string()).unwrap_or_default(),
                        value: dec(c.get("value"))?,
                        reference: text(c, "ref").to_string(),
                        period: c.get("period").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect(),
        })
        .collect()
}

/// Half a unit of the most precise figure involved, once per figure added.
fn tolerance(values: &[Dec]) -> Dec {
    let d = values
        .iter()
        .map(|v| v.decimals())
        .max()
        .unwrap_or(0)
        .min(12);
    let half = Dec::new(5, d + 1).unwrap_or(Dec::ZERO);
    half.mul(Dec::from_int(values.len().max(1) as i64 - 1).max(Dec::ONE))
        .unwrap_or(half)
}

fn within(a: Dec, b: Dec, tol: Dec) -> bool {
    a.sub(b).map(|d| d.abs() <= tol).unwrap_or(false)
}

/// Recompute each reported total from the components the JavaScript check used.
fn totals(input: &Value) -> Vec<Value> {
    list(input, "totals")
        .iter()
        .filter_map(|t| {
            let stated = dec(t.get("stated"))?;
            let comps: Vec<Dec> = list(t, "components").iter().filter_map(|c| dec(c.get("value"))).collect();
            if comps.is_empty() || comps.len() != list(t, "components").len() {
                return Some(json!({ "ref": text(t, "ref"), "status": "cannot_verify", "note": "a component value is not a number" }));
            }
            let mut sum = Dec::ZERO;
            for c in &comps {
                sum = sum.add(*c).ok()?;
            }
            let mut all = comps.clone();
            all.push(stated);
            let ok = within(sum, stated, tolerance(&all));
            let js_ok = t.get("js_ok").and_then(Value::as_bool);
            let js_value = dec(t.get("js_recomputed"));
            let value_agrees = js_value.map(|v| within(v, sum, Dec::new(1, 6).unwrap_or(Dec::ZERO))).unwrap_or(true);
            Some(json!({
                "ref": text(t, "ref"),
                "label": text(t, "label"),
                "stated": num(stated),
                "recomputed": num(sum),
                "ok": ok,
                "agrees_with_js": js_ok.map(|j| j == ok && value_agrees),
                "message": if ok { format!("{} equals the sum of its {} components ({}).", text(t, "label"), comps.len(), group(sum)) }
                           else { format!("{}: stated {} is {} than the {} its components add up to.", text(t, "label"), group(stated), gap_text(stated, sum), group(sum)) },
            }))
        })
        .collect()
}

struct Rule {
    name: &'static str,
    result: &'static str,
    terms: &'static [&'static str],
    optional: &'static [&'static str],
    /// an optional line counts only when it sits below this line and above the result
    /// (an exchange-rate line above "net change" is part of the change, not of the closing balance)
    optional_after: &'static str,
    /// skip the rule when this line exists (a "total liabilities and equity" line is checked against
    /// total assets instead, so one imbalance gives one finding)
    unless: &'static str,
}

const RULES: [Rule; 5] = [
    Rule {
        name: "Total assets = Total liabilities + Total equity",
        result: "total_assets",
        terms: &["total_liabilities", "total_equity"],
        optional: &[],
        optional_after: "",
        unless: "total_le",
    },
    Rule {
        name: "Total liabilities and equity = Total assets",
        result: "total_le",
        terms: &["total_assets"],
        optional: &[],
        optional_after: "",
        unless: "",
    },
    Rule {
        name: "Net change in cash = Operating + Investing + Financing cash flows",
        result: "net_change_cash",
        terms: &["cfo", "cfi", "cff"],
        optional: &["fx_effect"],
        optional_after: "cfo",
        unless: "",
    },
    Rule {
        name: "Closing cash = Opening cash + Net change in cash",
        result: "closing_cash",
        terms: &["opening_cash", "net_change_cash"],
        optional: &["fx_effect"],
        optional_after: "net_change_cash",
        unless: "",
    },
    Rule {
        name: "Cash per balance sheet = Closing cash in the cash flow statement",
        result: "cash_per_balance_sheet",
        terms: &["closing_cash"],
        optional: &[],
        optional_after: "",
        unless: "",
    },
];

fn first<'a>(rows: &'a [Row], class: &str) -> Option<&'a Row> {
    rows.iter()
        .find(|r| r.class == Some(class) && !r.cells.is_empty())
}

fn cell<'a>(row: &'a Row, col: &str) -> Option<&'a Cell> {
    row.cells.iter().find(|c| c.col == col)
}

fn reconciliations(input: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for block in list(input, "blocks") {
        let rows = rows_of(block);
        for rule in &RULES {
            let Some(res) = first(&rows, rule.result) else {
                continue;
            };
            if !rule.unless.is_empty() && first(&rows, rule.unless).is_some() {
                continue;
            }
            let terms: Option<Vec<&Row>> = rule.terms.iter().map(|t| first(&rows, t)).collect();
            let Some(terms) = terms else { continue };
            let pos = |r: &Row| rows.iter().position(|x| std::ptr::eq(x, r));
            let res_pos = pos(res).unwrap_or(0);
            let after = first(&rows, rule.optional_after).and_then(pos);
            let extras: Vec<&Row> = rule
                .optional
                .iter()
                .filter_map(|t| first(&rows, t))
                .filter(|r| matches!((after, pos(r)), (Some(a), Some(p)) if p > a && p < res_pos))
                .collect();
            for stated in &res.cells {
                let mut parts: Vec<(&Row, &Cell)> = Vec::new();
                let mut complete = true;
                for r in terms.iter().chain(extras.iter()) {
                    match cell(r, &stated.col) {
                        Some(c) => parts.push((r, c)),
                        None => complete = false,
                    }
                }
                if !complete {
                    continue;
                }
                let mut sum = Dec::ZERO;
                for (_, c) in &parts {
                    match sum.add(c.value) {
                        Ok(s) => sum = s,
                        Err(_) => complete = false,
                    }
                }
                if !complete {
                    continue;
                }
                let mut all: Vec<Dec> = parts.iter().map(|(_, c)| c.value).collect();
                all.push(stated.value);
                let ok = within(sum, stated.value, tolerance(&all));
                let diff = stated.value.sub(sum).unwrap_or(Dec::ZERO);
                out.push(json!({
                    "rule": rule.name,
                    "block": text(block, "name"),
                    "ref": stated.reference,
                    "label": res.label,
                    "period": stated.period,
                    "ok": ok,
                    "stated": num(stated.value),
                    "recomputed": num(sum),
                    "difference": if ok { num(Dec::ZERO) } else { num(diff) },
                    "direction": if ok { Value::Null } else { json!(if diff.is_negative() { "understated" } else { "overstated" }) },
                    "terms": parts.iter().map(|(r, c)| json!({ "label": r.label, "ref": c.reference, "value": num(c.value) })).collect::<Vec<_>>(),
                    "message": if ok {
                        format!("{} holds at {} ({}).", rule.name, stated.reference, group(sum))
                    } else {
                        format!("{} fails at {}: stated {} is {} than the {} from {}.", rule.name, stated.reference, group(stated.value), gap_text(stated.value, sum), group(sum),
                            parts.iter().map(|(r, c)| format!("{} {}", r.label, group(c.value))).collect::<Vec<_>>().join(", "))
                    },
                }));
            }
        }
    }
    out.extend(cross_statement(input));
    link_derived(&mut out);
    out
}

fn year_of(period: &Value) -> Option<String> {
    let p = period.as_str()?;
    let b = p.as_bytes();
    (0..b.len().saturating_sub(3)).find_map(|i| {
        let w = &p[i..i + 4];
        let edge = |j: usize| j >= b.len() || !b[j].is_ascii_digit();
        ((w.starts_with("19") || w.starts_with("20"))
            && w.bytes().all(|c| c.is_ascii_digit())
            && (i == 0 || !b[i - 1].is_ascii_digit())
            && edge(i + 4))
        .then(|| w.to_string())
    })
}

/// Closing cash in a cash-flow statement must equal cash on the balance sheet of the same date.
/// Only used when the cash-flow statement does not already repeat the balance-sheet figure.
fn cross_statement(input: &Value) -> Vec<Value> {
    let blocks: Vec<(String, Vec<Row>)> = list(input, "blocks")
        .iter()
        .map(|b| (text(b, "name").to_string(), rows_of(b)))
        .collect();
    let mut out = Vec::new();
    for (cf_name, cf) in &blocks {
        let Some(closing) = first(cf, "closing_cash") else {
            continue;
        };
        if first(cf, "cash_per_balance_sheet").is_some() {
            continue;
        }
        for (bs_name, bs) in &blocks {
            if bs_name == cf_name || first(bs, "total_assets").is_none() {
                continue;
            }
            let Some(cash) = first(bs, "bs_cash") else {
                continue;
            };
            for c in &closing.cells {
                let single = closing.cells.len() == 1 && cash.cells.len() == 1;
                let Some(b) = cash.cells.iter().find(|b| {
                    single
                        || (year_of(&b.period).is_some()
                            && year_of(&b.period) == year_of(&c.period))
                }) else {
                    continue;
                };
                let ok = within(c.value, b.value, tolerance(&[c.value, b.value]));
                let diff = c.value.sub(b.value).unwrap_or(Dec::ZERO);
                out.push(json!({
                    "rule": "Closing cash (cash flow statement) = Cash (balance sheet)",
                    "block": cf_name, "ref": c.reference, "label": closing.label, "period": c.period, "ok": ok,
                    "stated": num(c.value), "recomputed": num(b.value),
                    "difference": if ok { num(Dec::ZERO) } else { num(diff) },
                    "direction": if ok { Value::Null } else { json!(if diff.is_negative() { "understated" } else { "overstated" }) },
                    "terms": [json!({ "label": cash.label, "ref": b.reference, "value": num(b.value) })],
                    "assumption": if single { json!("Each statement shows one period; they are taken to be the same year.") } else { Value::Null },
                    "message": if ok { format!("Closing cash at {} agrees with the balance sheet ({}, {}).", c.reference, b.reference, group(b.value)) }
                               else { format!("Closing cash in {cf_name} ({} at {}) is {} than cash on the balance sheet ({} at {}).", group(c.value), c.reference, gap_text(c.value, b.value), group(b.value), b.reference) },
                }));
            }
        }
    }
    out
}

/// Follows an error through the rules that use it, in statement order:
/// * a failed rule that holds once a term is replaced by that term's recomputed value is the same
///   error carried forward (severity info, `derived_from`);
/// * a rule that holds with the stated figures but uses a misstated term inherits the misstatement
///   (`propagated`, severity medium): "closing cash adds up, but it uses the overstated net change";
/// * a rule that still fails after the correction keeps its severity, and the message splits the
///   difference into the part carried over and the part that remains.
fn link_derived(found: &mut [Value]) {
    // (ref, how much the stated figure exceeds its correct value, root cause ref)
    let mut excess: Vec<(String, Dec, String)> = Vec::new();
    for f in found.iter_mut() {
        let (Some(stated), Some(sum)) = (dec(f.get("stated")), dec(f.get("recomputed"))) else {
            continue;
        };
        let ok = f["ok"] == json!(true);
        let mut shift = Dec::ZERO;
        let mut from: Vec<String> = Vec::new();
        let mut values = vec![stated];
        for t in list(f, "terms") {
            let Some(v) = dec(t.get("value")) else {
                continue;
            };
            values.push(v);
            if let Some((_, e, root)) = excess.iter().find(|(r, _, _)| r == text(t, "ref")) {
                shift = shift.add(*e).unwrap_or(shift);
                from.push(root.clone());
            }
        }
        let own_ref = text(f, "ref").to_string();
        if shift.is_zero() {
            if !ok {
                excess.push((
                    own_ref.clone(),
                    stated.sub(sum).unwrap_or(Dec::ZERO),
                    own_ref,
                ));
            }
            continue;
        }
        from.dedup();
        let corrected = sum.sub(shift).unwrap_or(sum);
        let roots = from.join(", ");
        if ok {
            // consistent with its inputs, but one of them is wrong
            let e = stated.sub(corrected).unwrap_or(Dec::ZERO);
            let msg = format!(
                "{} holds with the stated figures at {own_ref}, but it uses a misstated figure (same root cause as {roots}); with the recomputed value {} would be {}, so the reported {} is {} too {}.",
                text(f, "rule"), text(f, "label"), group(corrected), group(stated), group(e.abs()), if e.is_negative() { "low" } else { "high" }
            );
            f["ok"] = json!(false);
            f["severity"] = json!("medium");
            f["propagated"] = json!(true);
            f["derived_from"] = json!(from);
            f["difference"] = num(e);
            f["direction"] = json!(if e.is_negative() {
                "understated"
            } else {
                "overstated"
            });
            f["recomputed"] = num(corrected);
            f["message"] = json!(msg);
            excess.push((own_ref, e, roots));
        } else if within(corrected, stated, tolerance(&values)) {
            let msg = format!("{} This follows from the error at {roots}: with its recomputed value the relationship holds, so it is the same problem, not a second one.", text(f, "message"));
            f["severity"] = json!("info");
            f["derived_from"] = json!(from);
            f["message"] = json!(msg);
        } else {
            let remaining = stated.sub(corrected).unwrap_or(Dec::ZERO);
            let carried = sum.sub(corrected).unwrap_or(Dec::ZERO);
            let msg = format!("{} Of this, {} is carried over from the error at {roots}; a difference of {} remains after correcting it.", text(f, "message"), group(carried.abs()), group(remaining.abs()));
            f["message"] = json!(msg);
            f["carried_from"] = json!(from);
            f["remaining_difference"] = num(remaining);
            excess.push((own_ref.clone(), remaining, own_ref));
        }
    }
}

/// Margins in percent, rounded half-to-even to 4 decimals (the same rule the Python validator uses).
fn margins(input: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for block in list(input, "blocks") {
        let rows = rows_of(block);
        let Some(rev) = first(&rows, "revenue") else {
            continue;
        };
        for (metric, class) in [
            ("gross_margin", "gross_profit"),
            ("operating_margin", "operating_income"),
            ("net_margin", "net_income"),
        ] {
            let Some(row) = first(&rows, class) else {
                continue;
            };
            for c in &row.cells {
                let Some(r) = cell(rev, &c.col) else { continue };
                if r.value.is_zero() {
                    continue;
                }
                let Ok(m) = c
                    .value
                    .div(r.value)
                    .and_then(|x| x.mul(Dec::from_int(100)))
                    .and_then(|x| x.round_dp(4, Rounding::HalfEven))
                else {
                    continue;
                };
                out.push(json!({ "block": text(block, "name"), "metric": metric, "period": c.period, "col": c.col, "numerator_ref": c.reference, "revenue_ref": r.reference, "value": num(m) }));
            }
        }
    }
    out
}

/// Formulas recomputed by the Python validator: add the same operands again, exactly.
fn python_formulas(input: &Value) -> Vec<Value> {
    list(input, "python_formulas")
        .iter()
        .map(|f| {
            let mut sum = Dec::ZERO;
            let mut ok = true;
            for o in list(f, "operands") {
                let sign = o.get("sign").and_then(Value::as_i64).unwrap_or(1);
                match dec(o.get("value")) {
                    Some(v) => match sum.add(if sign < 0 { v.neg() } else { v }) {
                        Ok(s) => sum = s,
                        Err(_) => ok = false,
                    },
                    None => ok = false,
                }
            }
            let py = dec(f.get("recomputed"));
            json!({
                "ref": text(f, "ref"),
                "rust_recomputed": if ok { num(sum) } else { Value::Null },
                "python_recomputed": py.map(num),
                "agree": ok && py == Some(sum),
            })
        })
        .collect()
}

pub fn verify(input: &Value) -> Value {
    let t = totals(input);
    let r = reconciliations(input);
    let p = python_formulas(input);
    let summary = json!({
        "totals_checked": t.len(),
        "totals_disagreeing_with_js": t.iter().filter(|x| x.get("agrees_with_js") == Some(&json!(false))).count(),
        "reconciliations_checked": r.len(),
        "reconciliations_failed": r.iter().filter(|x| x.get("ok") == Some(&json!(false))).count(),
        "python_formulas_checked": p.len(),
        "python_formulas_disagreeing": p.iter().filter(|x| x.get("agree") == Some(&json!(false))).count(),
    });
    json!({ "totals": t, "reconciliations": r, "margins": margins(input), "python_formulas": p, "summary": summary })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(rows: &[(&str, &[f64])]) -> Value {
        json!({ "name": "S", "rows": rows.iter().enumerate().map(|(i, (l, v))| json!({
            "label": l,
            "cells": v.iter().enumerate().map(|(c, x)| json!({ "col": c, "value": x, "ref": format!("S!{}{}", (b'B' + c as u8) as char, i + 1), "period": format!("FY{}", 2023 + c) })).collect::<Vec<_>>()
        })).collect::<Vec<_>>() })
    }

    #[test]
    fn classifies_common_labels() {
        assert_eq!(
            classify("Net cash (used in) investing activities"),
            Some("cfi")
        );
        assert_eq!(
            classify("Net cash provided by operating activities"),
            Some("cfo")
        );
        assert_eq!(
            classify("Net increase (decrease) in cash and cash equivalents"),
            Some("net_change_cash")
        );
        assert_eq!(
            classify("Cash and cash equivalents at beginning of year"),
            Some("opening_cash")
        );
        assert_eq!(classify("Cash at end of period"), Some("closing_cash"));
        assert_eq!(
            classify("Total liabilities and shareholders' equity"),
            Some("total_le")
        );
        assert_eq!(classify("Total stockholders' equity"), Some("total_equity"));
        assert_eq!(
            classify("Cash generated from operations before working capital changes"),
            None
        );
        assert_eq!(classify("Marketing expense"), None);
    }

    #[test]
    fn cash_flow_reconciliation_detects_and_passes() {
        let ok = block(&[
            ("Net cash from operating activities", &[1200.0]),
            ("Net cash used in investing activities", &[-450.0]),
            ("Net cash used in financing activities", &[-300.0]),
            ("Net increase in cash", &[450.0]),
            ("Cash at beginning of year", &[800.0]),
            ("Cash at end of year", &[1250.0]),
        ]);
        let r = reconciliations(&json!({ "blocks": [ok] }));
        assert_eq!(r.len(), 2);
        assert!(r.iter().all(|x| x["ok"] == json!(true)), "{r:?}");

        let bad = block(&[
            ("Net cash from operating activities", &[1200.0]),
            ("Net cash used in investing activities", &[-450.0]),
            ("Net cash used in financing activities", &[-300.0]),
            ("Net increase in cash", &[500.0]),
            ("Cash at beginning of year", &[800.0]),
            ("Cash at end of year", &[1250.0]),
        ]);
        let r = reconciliations(&json!({ "blocks": [bad] }));
        let f = r
            .iter()
            .find(|x| x["rule"].as_str().unwrap().starts_with("Net change"))
            .unwrap();
        assert_eq!(f["ok"], json!(false));
        assert_eq!(f["direction"], json!("overstated"));
        assert_eq!(f["difference"].to_string(), "50");
        // opening + stated change = 1300 ≠ 1250, but with the recomputed change (450) it holds: one error, not two
        let closing = r
            .iter()
            .find(|x| x["rule"].as_str().unwrap().starts_with("Closing"))
            .unwrap();
        assert_eq!(closing["ok"], json!(false));
        assert_eq!(closing["severity"], json!("info"));
        assert_eq!(closing["derived_from"], json!(["S!B4"]));
    }

    #[test]
    fn exchange_effect_is_included_when_present() {
        let b = block(&[
            ("Net cash from operating activities", &[100.0]),
            ("Net cash from investing activities", &[-20.0]),
            ("Net cash from financing activities", &[-10.0]),
            ("Effect of exchange rate changes on cash", &[5.0]),
            ("Net increase in cash", &[75.0]),
            ("Cash at beginning of year", &[25.0]),
            ("Cash at end of year", &[100.0]),
        ]);
        let r = reconciliations(&json!({ "blocks": [b] }));
        assert!(r.iter().all(|x| x["ok"] == json!(true)), "{r:?}");
        // the exchange effect shown after the net change belongs to the closing balance
        let b = block(&[
            ("Net cash from operating activities", &[100.0]),
            ("Net cash from investing activities", &[-20.0]),
            ("Net cash from financing activities", &[-10.0]),
            ("Net increase in cash", &[70.0]),
            ("Effect of exchange rate changes on cash", &[5.0]),
            ("Cash at beginning of year", &[25.0]),
            ("Cash at end of year", &[100.0]),
        ]);
        let r = reconciliations(&json!({ "blocks": [b] }));
        assert_eq!(r.len(), 2);
        assert!(r.iter().all(|x| x["ok"] == json!(true)), "{r:?}");
    }

    #[test]
    fn balance_sheet_reconciles_by_period() {
        let b = block(&[
            ("Total assets", &[5000.0, 5600.0]),
            ("Total liabilities", &[3000.0, 3100.0]),
            ("Total equity", &[2000.0, 2400.0]),
        ]);
        let r = reconciliations(&json!({ "blocks": [b] }));
        assert_eq!(r.len(), 2);
        assert_eq!(r[0]["ok"], json!(true));
        assert_eq!(r[1]["ok"], json!(false));
        assert_eq!(r[1]["direction"], json!("overstated"));
    }

    #[test]
    fn totals_are_re_added_exactly() {
        let t = json!({ "totals": [
            { "ref": "S!B11", "label": "Total operating expenses", "stated": 2830, "components": [{ "value": 1390 }, { "value": 940 }, { "value": 600 }], "js_ok": false, "js_recomputed": 2930 },
            { "ref": "S!C11", "label": "Total", "stated": 0.3, "components": [{ "value": 0.1 }, { "value": 0.2 }], "js_ok": true, "js_recomputed": 0.30000000000000004 }
        ]});
        let r = totals(&t);
        assert_eq!(r[0]["ok"], json!(false));
        assert_eq!(r[0]["recomputed"].to_string(), "2930");
        assert_eq!(r[0]["agrees_with_js"], json!(true));
        assert_eq!(r[1]["ok"], json!(true));
        assert_eq!(r[1]["agrees_with_js"], json!(true));
    }

    #[test]
    fn qualified_labels_and_cash_links() {
        assert_eq!(
            classify("Reported net increase in cash"),
            Some("net_change_cash")
        );
        assert_eq!(
            classify("Reported total liabilities and equity"),
            Some("total_le")
        );
        assert_eq!(classify("Revenue (USD)"), Some("revenue"));
        assert_eq!(
            classify("Cash at end of year per Balance Sheet"),
            Some("cash_per_balance_sheet")
        );
        assert_eq!(classify("Cash and cash equivalents"), Some("bs_cash"));
        // a cash-flow statement that repeats the balance-sheet figure: both differences are found
        let cf = block(&[
            ("Net cash from operating activities", &[240.0]),
            ("Net cash from investing activities", &[-180.0]),
            ("Net cash from financing activities", &[60.0]),
            ("Reported net increase in cash", &[150.0]),
            ("Cash at beginning of year", &[90.0]),
            ("Reported cash at end of year", &[240.0]),
            ("Cash at end of year per Balance Sheet", &[180.0]),
        ]);
        let r = reconciliations(&json!({ "blocks": [cf] }));
        let by = |p: &str| {
            r.iter()
                .find(|x| x["rule"].as_str().unwrap().starts_with(p))
                .unwrap()
                .clone()
        };
        assert_eq!(by("Net change")["difference"].to_string(), "30");
        // closing cash adds up with the stated change, but inherits its 30 overstatement
        let closing = by("Closing cash =");
        assert_eq!(closing["ok"], json!(false));
        assert_eq!(closing["propagated"], json!(true));
        assert_eq!(closing["severity"], json!("medium"));
        assert_eq!(closing["difference"].to_string(), "30");
        // 60 apart from the balance sheet: 30 carried over, 30 remains (90 + 120 = 210, not 180)
        let bs = by("Cash per balance sheet");
        assert_eq!(bs["ok"], json!(false));
        assert_eq!(bs["severity"], Value::Null);
        assert_eq!(bs["remaining_difference"].to_string(), "-30");
        assert!(
            bs["message"]
                .as_str()
                .unwrap()
                .contains("Of this, 30 is carried over"),
            "{bs}"
        );
    }

    #[test]
    fn closing_cash_against_the_balance_sheet() {
        let cf = json!({ "name": "CF", "rows": [
            { "label": "Cash at end of year", "cells": [{ "col": 1, "value": 240, "ref": "CF!B8", "period": "FY2025" }] }] });
        let bs = json!({ "name": "BS", "rows": [
            { "label": "Cash and cash equivalents", "cells": [{ "col": 1, "value": 180, "ref": "BS!B3", "period": "As of 31 Dec 2025" }] },
            { "label": "Total assets", "cells": [{ "col": 1, "value": 1560, "ref": "BS!B8", "period": "As of 31 Dec 2025" }] }] });
        let r = cross_statement(&json!({ "blocks": [cf, bs] }));
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["ok"], json!(false));
        assert_eq!(r[0]["direction"], json!("overstated"));
        assert_eq!(year_of(&json!("As of 31 Dec 2025")), Some("2025".into()));
        assert_eq!(year_of(&json!("FY25")), None);
    }

    #[test]
    fn margins_round_half_even() {
        let b = block(&[
            ("Revenue", &[5000000.0]),
            ("Net income", &[812000.0]),
            ("Operating income", &[1270000.0]),
        ]);
        let m = margins(&json!({ "blocks": [b] }));
        assert_eq!(
            m.iter().find(|x| x["metric"] == "net_margin").unwrap()["value"].to_string(),
            "16.24"
        );
        assert_eq!(
            m.iter()
                .find(|x| x["metric"] == "operating_margin")
                .unwrap()["value"]
                .to_string(),
            "25.4"
        );
    }

    #[test]
    fn python_formula_cross_check() {
        let p = python_formulas(&json!({ "python_formulas": [
            { "ref": "S!B9", "operands": [{ "value": "0.1" }, { "value": "0.2" }], "recomputed": "0.3" },
            { "ref": "S!B10", "operands": [{ "value": 10 }, { "value": 4, "sign": -1 }], "recomputed": "7" }
        ]}));
        assert_eq!(p[0]["agree"], json!(true));
        assert_eq!(p[1]["agree"], json!(false));
    }
}
