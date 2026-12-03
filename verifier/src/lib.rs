//! QRS independent verifier.
//!
//! Re-checks the JavaScript audit with separately written code and exact decimal arithmetic.
//! It never calls the AI model and never sees its reasoning, only the structured report and
//! the parsed source tables.

pub mod audit;
pub mod decimal;
pub mod expr;
pub mod json;
pub mod statements;

use serde_json::{json, Value};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Runs one request: `{"cmd": "audit" | "statements" | "version", ...}`.
pub fn run(input: &Value) -> Value {
    let body = match input.get("cmd").and_then(Value::as_str) {
        Some("audit") => audit::verify(input),
        Some("statements") => statements::verify(input),
        Some("version") => json!({}),
        other => return json!({ "error": format!("unknown command {:?}", other.unwrap_or("")) }),
    };
    let mut out = json!({ "engine": "qrs-verify", "version": VERSION, "numeric": "exact decimal, i128 mantissa, up to 18 decimals, half-even division" });
    if let (Some(o), Value::Object(b)) = (out.as_object_mut(), body) {
        o.extend(b);
    }
    out
}
