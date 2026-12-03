//! Independent re-check of a finished audit report.
//!
//! The JavaScript audit decides each status; this module re-derives what it can without
//! trusting those decisions:
//!
//! 1. every calculation is re-evaluated with exact decimals from the source values of the facts,
//!    and its status is re-decided with the stated-precision rule;
//! 2. every evidence reference (formula inputs, finding references, conclusion dependencies)
//!    must point at something that exists, and verified facts must carry a source location;
//! 3. the summary counts must equal the lists they summarise;
//! 4. every finding must fall into exactly one category, and every calculation error must be
//!    reported as a finding;
//! 5. the verdict must follow from the findings: "Supported" is not allowed while anything
//!    blocks it, and "Contradicted" needs a contradicted dependency.

use crate::decimal::Dec;
use crate::expr::{Expr, Val};
use crate::json::{dec, gap_text, group, list, num, strings, text};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const VERIFIED_FACT: [&str; 3] = ["verified", "verified_ocr", "verified_weak"];
const TRACED_FACT: [&str; 4] = ["verified", "verified_ocr", "verified_weak", "user_provided"];
const GOOD_DEP: [&str; 12] = [
    "verified",
    "verified_ocr",
    "verified_weak",
    "user_provided",
    "computed",
    "verified_arithmetic",
    "supported",
    "satisfied",
    "refuted_assertion",
    "confirmed_assertion",
    "forward_looking",
    "consistent",
];
const BAD_DEP: [&str; 5] = [
    "mismatch",
    "error",
    "contradicted",
    "violated",
    "inconsistent",
];

/// The category of a finding, by the type the audit gave it.
pub fn category(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "calculation_vs_claim"
        | "definition_error"
        | "arithmetic_error"
        | "arithmetic_and_input_error"
        | "scaling_error"
        | "sign_error"
        | "input_error"
        | "prediction_derivation"
        | "invalid_interval" => "calculation_error",
        "source_internal_inconsistency" => "reporting_discrepancy",
        "conflicting_sources" => "source_contradiction",
        "source_vs_analysis" | "misread_source" | "unit_conversion" => "evidence_mismatch",
        "claim_vs_evidence" | "unsupported_conclusion" => "unsupported_claim",
        "constraint_violation" => "constraint_violation",
        "user_assertion_refuted" | "input_assertion_error" => "user_assertion",
        "untraced_figure" => "missing_evidence",
        "engine_disagreement" => "engine_disagreement",
        _ => return None,
    })
}

/// What the stated-precision rule says about a stated result (same rule as `tolFor` in server/audit.js).
fn decide(claimed: Option<Dec>, value: Val) -> &'static str {
    let Some(c) = claimed else { return "computed" };
    // within one unit of the stated figure's last digit: half a unit is rounding, a full unit a rounding slip
    let mut tol = c.precision_unit();
    if !value.exact {
        // float-based functions: allow one part in 10^9 on top of the rounding of the stated figure
        let rel = Dec::from_f64(value.d.to_f64().abs().max(1.0) * 1e-9).unwrap_or(Dec::ZERO);
        tol = tol.add(rel).unwrap_or(tol);
    }
    match c.sub(value.d) {
        Ok(d) if d.abs() <= tol => "match",
        _ => "error",
    }
}

fn js_class(status: &str) -> &'static str {
    match status {
        "verified" | "verified_arithmetic" => "match",
        "error" => "error",
        "computed" => "computed",
        _ => "cannot_verify",
    }
}

struct CalcOut {
    rows: Vec<Value>,
    disagreements: Vec<Value>,
    reference_issues: Vec<String>,
}

fn check_calculations(a: &Value) -> CalcOut {
    let mut scope: HashMap<String, Val> = HashMap::new();
    let fact_ids: HashSet<String> = list(a, "facts")
        .iter()
        .map(|f| text(f, "id").to_string())
        .collect();
    for f in list(a, "facts") {
        if let Some(v) = dec(f.get("audit_value")) {
            scope.insert(text(f, "id").to_string(), Val { d: v, exact: true });
        }
    }
    let calcs = list(a, "calculations");
    let calc_ids: HashSet<String> = calcs.iter().map(|c| text(c, "id").to_string()).collect();
    let mut out = CalcOut {
        rows: Vec::new(),
        disagreements: Vec::new(),
        reference_issues: Vec::new(),
    };
    let mut done: HashMap<String, Value> = HashMap::new();
    let mut pending: Vec<&Value> = calcs.iter().collect();
    // evaluate in dependency order, as far as the references allow
    for _ in 0..=calcs.len() {
        let before = pending.len();
        pending.retain(|c| {
            let id = text(c, "id").to_string();
            let parsed = Expr::parse(text(c, "expression"));
            let refs = parsed.as_ref().map(|e| e.refs()).unwrap_or_default();
            if refs.iter().any(|r| r != &id && calc_ids.contains(r) && !done.contains_key(r)) {
                return true; // wait for the calculation it uses
            }
            for r in &refs {
                if !fact_ids.contains(r) && !calc_ids.contains(r) {
                    out.reference_issues.push(format!("{id} uses \"{r}\", which is not a fact or calculation in this analysis."));
                }
            }
            let js_status = text(c, "status");
            let js_err = c.get("error").map(|e| text(e, "type")).unwrap_or("");
            let claimed = dec(c.get("claimed"));
            let evaluated = parsed.and_then(|e| e.eval(&scope));
            let (rust_status, value, note) = match &evaluated {
                Err(e) => ("cannot_verify", None, format!("not recomputable: {e}")),
                Ok(v) if js_err == "definition_error" => {
                    // the written formula sums the wrong items; the JS audit replaced it with the sum of the
                    // correct components. Check the written formula's arithmetic, then judge the claim against
                    // the corrected value the report uses.
                    let corrected = dec(c.get("recomputed"));
                    let arith_ok = dec(c.get("arithmetic_result")).map(|x| x.sub(v.d).map(|d| d.abs() <= Dec::new(1, 6).unwrap_or(Dec::ZERO)).unwrap_or(false)).unwrap_or(true);
                    match corrected {
                        Some(cv) => {
                            scope.insert(id.clone(), Val { d: cv, exact: true });
                            let st = decide(claimed, Val { d: cv, exact: true });
                            (st, Some(*v), if arith_ok { "written formula re-evaluated; claim judged against the corrected definition".to_string() } else { "the written formula's arithmetic differs from the report".to_string() })
                        }
                        None => ("cannot_verify", Some(*v), "corrected value missing".to_string()),
                    }
                }
                Ok(v) => {
                    scope.insert(id.clone(), *v);
                    (decide(claimed, *v), Some(*v), String::new())
                }
            };
            let js = js_class(js_status);
            // the value the report shows must equal ours (allowing binary-float noise in the JS value)
            let js_value = dec(c.get(if js_err == "definition_error" { "arithmetic_result" } else { "recomputed" }));
            let value_agrees = match (js_value, value) {
                (Some(j), Some(v)) => {
                    let noise = Dec::from_f64(v.d.to_f64().abs().max(1.0) * 1e-9).unwrap_or(Dec::ZERO);
                    j.sub(v.d).map(|d| d.abs() <= noise).unwrap_or(false)
                }
                (None, None) => true,
                (None, Some(_)) => js == "cannot_verify",
                (Some(_), None) => false,
            };
            let status_agrees = js == rust_status;
            let row = json!({
                "id": id,
                "expression": text(c, "expression"),
                "claimed": claimed.map(num),
                "rust_value": value.map(|v| num(v.d)),
                "exact": value.map(|v| v.exact),
                "rust_status": rust_status,
                "js_status": js_status,
                "agree": status_agrees && value_agrees,
                "note": note,
            });
            if !(status_agrees && value_agrees) {
                let why = if !status_agrees {
                    format!("the report says {} but exact recomputation says {}", js_status.replace('_', " "), rust_status.replace('_', " "))
                } else {
                    format!("the recomputed value differs ({} vs {})", js_value.map(group).unwrap_or_else(|| "none".into()), value.map(|v| group(v.d)).unwrap_or_else(|| "none".into()))
                };
                let detail = match (claimed, value) {
                    (Some(c), Some(v)) if rust_status == "error" => format!(" The stated {} is {} than the exact result {}.", group(c), gap_text(c, v.d), group(v.d)),
                    _ => String::new(),
                };
                out.disagreements.push(json!({ "id": id, "reason": format!("{id}: {why}.{detail}"), "rust_status": rust_status, "js_status": js_status }));
            }
            done.insert(id, row.clone());
            out.rows.push(row);
            false
        });
        if pending.is_empty() || pending.len() == before {
            break;
        }
    }
    for c in pending {
        out.reference_issues.push(format!(
            "{} has circular or unresolved references.",
            text(c, "id")
        ));
    }
    out
}

fn check_references(a: &Value, extra: &[String]) -> Vec<String> {
    let mut known: HashSet<String> = extra.iter().cloned().collect();
    for key in [
        "facts",
        "calculations",
        "claims",
        "constraints",
        "predictions",
        "assumptions",
        "missing",
        "contradictions",
    ] {
        for x in list(a, key) {
            if let Some(id) = x.get("id").and_then(Value::as_str) {
                known.insert(id.to_string());
            }
        }
    }
    let mut issues = Vec::new();
    for x in list(a, "contradictions") {
        for r in strings(x, "refs") {
            if !known.contains(&r) {
                issues.push(format!(
                    "{} refers to \"{r}\", which does not exist in the report.",
                    text(x, "id")
                ));
            }
        }
    }
    if let Some(c) = a.get("conclusion") {
        for r in strings(c, "depends_on") {
            if !known.contains(&r) {
                issues.push(format!(
                    "The conclusion depends on \"{r}\", which does not exist in the report."
                ));
            }
        }
    }
    for f in list(a, "facts") {
        let st = text(f, "status");
        if VERIFIED_FACT.contains(&st) {
            let p = f.get("provenance").cloned().unwrap_or(Value::Null);
            let located = !list(&p, "cells").is_empty()
                || p.get("page").map(|v| !v.is_null()).unwrap_or(false)
                || p.get("line").map(|v| !v.is_null()).unwrap_or(false);
            if !located {
                issues.push(format!(
                    "{} is marked {} but has no source location.",
                    text(f, "id"),
                    st.replace('_', " ")
                ));
            }
        }
    }
    issues
}

fn check_counts(a: &Value) -> Vec<String> {
    let stats = a.get("stats").cloned().unwrap_or(Value::Null);
    let calcs = list(a, "calculations");
    let missing = list(a, "missing");
    let count = |pred: &dyn Fn(&Value) -> bool, xs: &[Value]| xs.iter().filter(|x| pred(x)).count();
    let expected: [(&str, usize); 7] = [
        ("facts", list(a, "facts").len()),
        ("calcs", calcs.len()),
        (
            "calc_errors",
            count(&|c| text(c, "status") == "error", calcs),
        ),
        (
            "calcs_verified",
            count(
                &|c| ["verified", "verified_arithmetic", "computed"].contains(&text(c, "status")),
                calcs,
            ),
        ),
        ("contradictions", list(a, "contradictions").len()),
        (
            "high_missing",
            count(&|m| text(m, "materiality") == "high", missing),
        ),
        (
            "medium_missing",
            count(&|m| text(m, "materiality") == "medium", missing),
        ),
    ];
    let mut issues = Vec::new();
    for (k, n) in expected {
        match stats.get(k).and_then(Value::as_u64) {
            Some(v) if v as usize == n => {}
            Some(v) => issues.push(format!(
                "The summary counts {v} {} but the report lists {n}.",
                k.replace('_', " ")
            )),
            None => issues.push(format!("The summary has no \"{k}\" count.")),
        }
    }
    issues
}

fn check_classification(a: &Value) -> (Value, Vec<String>) {
    let mut counts: HashMap<&'static str, usize> = HashMap::new();
    let mut issues = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for x in list(a, "contradictions") {
        let kind = text(x, "type");
        let cat = if x.get("duplicate_of").map(|v| !v.is_null()).unwrap_or(false) {
            Some("duplicate")
        } else {
            category(kind)
        };
        match cat {
            Some(c) => *counts.entry(c).or_default() += 1,
            None => issues.push(format!(
                "{} has type \"{kind}\", which belongs to no category.",
                text(x, "id")
            )),
        }
        let mut refs = strings(x, "refs");
        refs.sort();
        let key = format!("{kind}|{}|{}", refs.join(","), text(x, "description"));
        if !seen.insert(key) {
            issues.push(format!("{} repeats an earlier finding.", text(x, "id")));
        }
    }
    for e in list(a, "errors") {
        if category(text(e, "type")).is_none() {
            issues.push(format!(
                "The error on {} has type \"{}\", which belongs to no category.",
                text(e, "ref"),
                text(e, "type")
            ));
        }
    }
    // every calculation error must be reported as a calculation finding
    for c in list(a, "calculations")
        .iter()
        .filter(|c| text(c, "status") == "error")
    {
        let id = text(c, "id");
        let reported = list(a, "contradictions").iter().any(|x| {
            category(text(x, "type")) == Some("calculation_error")
                && strings(x, "refs").iter().any(|r| r == id)
        });
        if !reported {
            issues.push(format!(
                "{id} is a calculation error but is not listed as a finding."
            ));
        }
    }
    counts.insert("missing_information", list(a, "missing").len());
    counts.insert("assumption", list(a, "assumptions").len());
    let mut sorted: Vec<_> = counts.into_iter().collect();
    sorted.sort();
    (
        json!(sorted
            .into_iter()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect::<serde_json::Map<_, _>>()),
        issues,
    )
}

fn check_verdict(a: &Value, disagreements: &[Value]) -> Value {
    let verdict = text(a, "verdict");
    let chain: HashSet<String> = strings(a, "chain").into_iter().collect();
    let mut blocking: Vec<String> = Vec::new();
    for c in list(a, "calculations")
        .iter()
        .filter(|c| chain.contains(text(c, "id")))
    {
        match text(c, "status") {
            "error" => blocking.push(format!("{} is a calculation error.", text(c, "id"))),
            "cannot_verify" => blocking.push(format!("{} could not be recomputed.", text(c, "id"))),
            _ => {}
        }
    }
    for f in list(a, "facts")
        .iter()
        .filter(|f| chain.contains(text(f, "id")))
    {
        if !TRACED_FACT.contains(&text(f, "status")) {
            blocking.push(format!(
                "{} is not verified ({}).",
                text(f, "id"),
                text(f, "status").replace('_', " ")
            ));
        }
    }
    for x in list(a, "contradictions") {
        let active = text(x, "severity") != "info"
            && x.get("acknowledged_by").map(Value::is_null).unwrap_or(true)
            && x.get("duplicate_of").map(Value::is_null).unwrap_or(true);
        if active
            && (strings(x, "refs").iter().any(|r| chain.contains(r))
                || text(x, "type") == "claim_vs_evidence")
        {
            blocking.push(format!(
                "{} ({}) is unresolved.",
                text(x, "id"),
                text(x, "type").replace('_', " ")
            ));
        }
    }
    let high = list(a, "missing")
        .iter()
        .filter(|m| text(m, "materiality") == "high")
        .count();
    if high > 0 {
        blocking.push(format!("{high} high-materiality information gap(s)."));
    }
    let untraced = list(a, "untraced").len();
    if untraced > 0 {
        blocking.push(format!("{untraced} figure(s) in the answer are untraced."));
    }
    if !disagreements.is_empty() {
        blocking.push(format!(
            "{} calculation(s) where the exact recomputation disagrees with the report.",
            disagreements.len()
        ));
    }
    let concl = a.get("conclusion").cloned().unwrap_or(Value::Null);
    let deps = list(&concl, "dependency_status");
    let mut forward = false;
    let mut contradicted = false;
    for d in deps {
        let st = text(d, "st");
        forward |= st == "forward_looking";
        contradicted |= BAD_DEP.contains(&st);
        if !GOOD_DEP.contains(&st) {
            blocking.push(format!(
                "The conclusion depends on {} ({}).",
                text(d, "id"),
                st.replace('_', " ")
            ));
        }
    }
    // a recommendation is advice about the future: it cannot be fully verified while it rests on
    // forward-looking items or high-impact assumptions
    if text(&concl, "type") == "recommendation" {
        let high_assume = list(a, "assumptions")
            .iter()
            .filter(|s| text(s, "impact") == "high")
            .count();
        if forward || high_assume > 0 {
            blocking.push(format!(
                "The recommendation rests on {}.",
                [
                    if forward {
                        Some("forward-looking dependencies".to_string())
                    } else {
                        None
                    },
                    if high_assume > 0 {
                        Some(format!("{high_assume} high-impact assumption(s)"))
                    } else {
                        None
                    }
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" and ")
            ));
        }
    }
    let check_failed = concl
        .get("check")
        .and_then(|c| c.get("result"))
        .and_then(|r| r.get("ok"))
        == Some(&json!(false));
    let mut issues = Vec::new();
    if verdict == "Supported" && !blocking.is_empty() {
        issues.push(format!(
            "The verdict is Supported, but {}",
            blocking.join(" ")
        ));
    }
    if verdict == "Contradicted" && !contradicted && !check_failed {
        issues.push("The verdict is Contradicted, but no dependency of the conclusion is contradicted and its rule check did not fail.".to_string());
    }
    if ![
        "Supported",
        "Partially Supported",
        "Contradicted",
        "Insufficient Evidence",
    ]
    .contains(&verdict)
    {
        issues.push(format!("\"{verdict}\" is not one of the four verdicts."));
    }
    json!({ "verdict": verdict, "supported_allowed": blocking.is_empty(), "blocking": blocking, "consistent": issues.is_empty(), "issues": issues })
}

pub fn verify(input: &Value) -> Value {
    let a = input.get("audit").cloned().unwrap_or(Value::Null);
    let extra = strings(input, "known_ids");
    let calc = check_calculations(&a);
    let mut refs = calc.reference_issues.clone();
    refs.extend(check_references(&a, &extra));
    let counts = check_counts(&a);
    let (categories, class_issues) = check_classification(&a);
    let verdict = check_verdict(&a, &calc.disagreements);
    let agreed = calc
        .rows
        .iter()
        .filter(|r| r["agree"] == json!(true))
        .count();
    let ok = calc.disagreements.is_empty()
        && refs.is_empty()
        && counts.is_empty()
        && class_issues.is_empty()
        && verdict["consistent"] == json!(true);
    json!({
        "ok": ok,
        "calculations": calc.rows,
        "calculations_checked": calc.rows.len(),
        "agreed": agreed,
        "disagreements": calc.disagreements,
        "reference_issues": refs,
        "count_issues": counts,
        "classification": { "counts": categories, "issues": class_issues },
        "verdict_check": verdict,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Value {
        json!({
            "facts": [
                { "id": "F1", "status": "verified", "claimed_value": 5000000, "audit_value": 5000000, "provenance": { "cells": ["S!B2"] } },
                { "id": "F2", "status": "verified", "claimed_value": 812000, "audit_value": 812000, "provenance": { "cells": ["S!B9"] } }
            ],
            "calculations": [
                { "id": "C1", "expression": "F2/F1*100", "claimed": 16.24, "recomputed": 16.24, "status": "verified" }
            ],
            "contradictions": [], "errors": [], "missing": [], "assumptions": [], "claims": [], "untraced": [],
            "chain": ["F1", "F2", "C1"], "verdict": "Supported",
            "conclusion": { "type": "calculation", "depends_on": ["C1"], "dependency_status": [{ "id": "C1", "st": "verified" }] },
            "stats": { "facts": 2, "calcs": 1, "calc_errors": 0, "calcs_verified": 1, "contradictions": 0, "high_missing": 0, "medium_missing": 0 }
        })
    }

    #[test]
    fn consistent_report_passes() {
        let r = verify(&json!({ "audit": base() }));
        assert_eq!(r["ok"], json!(true), "{r:#}");
        assert_eq!(r["agreed"], json!(1));
    }

    #[test]
    fn loose_match_is_caught() {
        // 6,405,000 stated against an exact 6,410,000: 5,000 off, far beyond the rounding of the stated figure
        let mut a = base();
        a["facts"][0]["audit_value"] = json!(10240000);
        a["facts"][1]["audit_value"] = json!(3830000);
        a["calculations"] = json!([{ "id": "C1", "expression": "F1-F2", "claimed": 6405000, "recomputed": 6410000, "status": "verified" }]);
        let r = verify(&json!({ "audit": a }));
        assert_eq!(r["disagreements"].as_array().unwrap().len(), 1);
        assert_eq!(r["calculations"][0]["rust_status"], json!("error"));
        assert!(r["disagreements"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("5,000 lower"));
        assert_eq!(r["verdict_check"]["supported_allowed"], json!(false));
    }

    #[test]
    fn last_digit_slip_is_rounding_not_error() {
        // 8.486 stated, exact 8.4854995: off by 0.0005005, within one unit (0.001) of the last digit
        let v = Val {
            d: Dec::parse("8.4854994629430").unwrap(),
            exact: true,
        };
        assert_eq!(decide(Dec::parse("8.486").ok(), v), "match");
        assert_eq!(decide(Dec::parse("8.487").ok(), v), "error");
        assert_eq!(
            decide(
                Dec::parse("6405000").ok(),
                Val {
                    d: Dec::parse("6410000").unwrap(),
                    exact: true
                }
            ),
            "error"
        );
        assert_eq!(
            decide(
                Dec::parse("6409900").ok(),
                Val {
                    d: Dec::parse("6410000").unwrap(),
                    exact: true
                }
            ),
            "match"
        );
    }

    #[test]
    fn wrong_counts_and_dangling_refs() {
        let mut a = base();
        a["stats"]["calc_errors"] = json!(2);
        a["contradictions"] = json!([{ "id": "X1", "type": "conflicting_sources", "severity": "high", "refs": ["F1", "F9"], "description": "d" }]);
        a["stats"]["contradictions"] = json!(1);
        let r = verify(&json!({ "audit": a }));
        assert!(r["count_issues"][0]
            .as_str()
            .unwrap()
            .contains("calc errors"));
        assert!(r["reference_issues"][0].as_str().unwrap().contains("F9"));
        assert_eq!(
            r["verdict_check"]["consistent"],
            json!(false),
            "Supported with an unresolved conflict on F1"
        );
    }

    #[test]
    fn unclassified_and_unreported_errors() {
        let mut a = base();
        a["calculations"][0]["claimed"] = json!(18);
        a["calculations"][0]["status"] = json!("error");
        a["contradictions"] = json!([{ "id": "X1", "type": "mystery", "severity": "high", "refs": ["F1"], "description": "d" }]);
        a["stats"]["calc_errors"] = json!(1);
        a["stats"]["calcs_verified"] = json!(0);
        a["stats"]["contradictions"] = json!(1);
        a["verdict"] = json!("Partially Supported");
        let r = verify(&json!({ "audit": a }));
        let issues = r["classification"]["issues"].as_array().unwrap();
        assert!(issues
            .iter()
            .any(|i| i.as_str().unwrap().contains("no category")));
        assert!(issues
            .iter()
            .any(|i| i.as_str().unwrap().contains("not listed as a finding")));
    }

    #[test]
    fn recommendation_on_assumptions_is_not_supported() {
        let mut a = base();
        a["conclusion"]["type"] = json!("recommendation");
        a["assumptions"] = json!([{ "text": "growth continues", "impact": "high" }]);
        let r = verify(&json!({ "audit": a }));
        assert_eq!(r["verdict_check"]["supported_allowed"], json!(false));
        assert_eq!(r["verdict_check"]["consistent"], json!(false));
    }

    #[test]
    fn contradicted_needs_a_basis() {
        let mut a = base();
        a["verdict"] = json!("Contradicted");
        let r = verify(&json!({ "audit": a }));
        assert_eq!(r["verdict_check"]["consistent"], json!(false));
    }

    #[test]
    fn categories_are_exclusive() {
        let mut a = base();
        a["contradictions"] = json!([
            { "id": "X1", "type": "source_internal_inconsistency", "severity": "high", "refs": ["F1"], "description": "a", "acknowledged_by": "C1" },
            { "id": "X2", "type": "constraint_violation", "severity": "info", "refs": ["F1"], "description": "b", "duplicate_of": "X1" },
            { "id": "X3", "type": "conflicting_sources", "severity": "high", "refs": ["F2"], "description": "c", "acknowledged_by": "C1" }
        ]);
        a["stats"]["contradictions"] = json!(3);
        let r = verify(&json!({ "audit": a }));
        let c = &r["classification"]["counts"];
        assert_eq!(c["reporting_discrepancy"], json!(1));
        assert_eq!(c["duplicate"], json!(1));
        assert_eq!(c["source_contradiction"], json!(1));
        assert_eq!(
            r["verdict_check"]["consistent"],
            json!(true),
            "acknowledged findings do not block: {r:#}"
        );
    }
}
