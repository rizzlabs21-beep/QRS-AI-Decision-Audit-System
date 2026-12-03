//! Small helpers for reading the JSON the Node.js server sends.

use crate::decimal::Dec;
use serde_json::Value;

/// A JSON number (or numeric string) as an exact decimal. Booleans, nulls and text are `None`.
pub fn dec(v: Option<&Value>) -> Option<Dec> {
    match v? {
        // with serde_json's `arbitrary_precision`, `to_string` returns the literal exactly as sent
        Value::Number(n) => Dec::parse(&n.to_string()).ok(),
        Value::String(s) => Dec::parse(s).ok(),
        _ => None,
    }
}

pub fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

pub fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

pub fn strings(v: &Value, key: &str) -> Vec<String> {
    list(v, key)
        .iter()
        .filter_map(|x| x.as_str().map(String::from))
        .collect()
}

/// A decimal as a JSON value: a number literal carrying every digit.
pub fn num(d: Dec) -> Value {
    serde_json::from_str(&d.to_string()).unwrap_or(Value::Null)
}

/// "100,000 lower (2.6%)": how a stated figure compares with the recomputed one.
pub fn gap_text(stated: Dec, recomputed: Dec) -> String {
    let diff = match stated.sub(recomputed) {
        Ok(d) => d,
        Err(_) => return "different".into(),
    };
    if diff.is_zero() {
        return "equal".into();
    }
    let dir = if diff.is_negative() {
        "lower"
    } else {
        "higher"
    };
    let pct = if recomputed.is_zero() {
        String::new()
    } else {
        diff.abs()
            .div(recomputed.abs())
            .and_then(|r| r.mul(Dec::from_int(100)))
            .and_then(|p| p.round_dp(1, crate::decimal::Rounding::HalfEven))
            .map(|p| format!(" ({p}%)"))
            .unwrap_or_default()
    };
    format!("{} {dir}{pct}", group(diff.abs()))
}

/// 1234567.5 → "1,234,567.5"
pub fn group(d: Dec) -> String {
    let s = d.to_string();
    let (neg, s) = s
        .strip_prefix('-')
        .map(|x| (true, x))
        .unwrap_or((false, s.as_str()));
    let (ip, fp) = s
        .split_once('.')
        .map(|(a, b)| (a, Some(b)))
        .unwrap_or((s, None));
    let mut out = String::new();
    for (i, ch) in ip.chars().enumerate() {
        if i > 0 && (ip.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    format!(
        "{}{}{}",
        if neg { "-" } else { "" },
        out,
        fp.map(|f| format!(".{f}")).unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn formats_gaps() {
        let d = |s: &str| Dec::parse(s).unwrap();
        assert_eq!(gap_text(d("3730000"), d("3830000")), "100,000 lower (2.6%)");
        assert_eq!(
            gap_text(d("1270000"), d("1170000")),
            "100,000 higher (8.5%)"
        );
        assert_eq!(group(d("-1234567.25")), "-1,234,567.25");
        assert_eq!(dec(Some(&serde_json::json!("12.50"))), Some(d("12.5")));
        assert_eq!(dec(Some(&serde_json::json!(true))), None);
    }
}
