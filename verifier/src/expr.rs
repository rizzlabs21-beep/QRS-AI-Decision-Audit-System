//! Formula evaluator for audit recomputation, written independently of the JavaScript one.
//!
//! Grammar (same surface syntax the analysis is asked to use):
//! `a + b`, `a - b`, `a * b`, `a / b`, `a % b`, `a ^ b`, unary `-`, comparisons
//! `< > <= >= == !=`, `&&`, `||`, parentheses, identifiers (fact and calculation ids)
//! and the functions abs, sqrt, ln, log10, exp, pow, min, max, sum, avg, round.
//!
//! Arithmetic uses exact decimals. sqrt, ln, log10, exp and non-integer powers cannot be exact;
//! they are computed in binary floating point and the result is marked `exact = false`.

use crate::decimal::{Dec, DecError, Rounding};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug)]
pub struct Val {
    pub d: Dec,
    pub exact: bool,
}

impl Val {
    fn exact(d: Dec) -> Val {
        Val { d, exact: true }
    }
    fn bool(b: bool, exact: bool) -> Val {
        Val {
            d: if b { Dec::ONE } else { Dec::ZERO },
            exact,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(String),
    Id(String),
    Op(&'static str),
}

const OPS2: [&str; 6] = ["<=", ">=", "==", "!=", "&&", "||"];
const OPS1: [&str; 11] = ["+", "-", "*", "/", "^", "(", ")", ",", "<", ">", "%"];

fn tokenize(src: &str) -> Result<Vec<Tok>, String> {
    let c: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < c.len() {
        let ch = c[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if ch.is_ascii_digit() || ch == '.' {
            let mut j = i;
            while j < c.len()
                && (c[j].is_ascii_digit()
                    || c[j] == '.'
                    || c[j] == '_'
                    || c[j] == 'e'
                    || c[j] == 'E')
            {
                if (c[j] == 'e' || c[j] == 'E')
                    && j + 1 < c.len()
                    && (c[j + 1] == '+' || c[j + 1] == '-')
                {
                    j += 1;
                }
                j += 1;
            }
            let raw: String = c[i..j].iter().filter(|x| **x != '_').collect();
            Dec::parse(&raw).map_err(|e| e.to_string())?;
            out.push(Tok::Num(raw));
            i = j;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let mut j = i;
            while j < c.len() && (c[j].is_ascii_alphanumeric() || c[j] == '_') {
                j += 1;
            }
            out.push(Tok::Id(c[i..j].iter().collect()));
            i = j;
            continue;
        }
        let two: String = c[i..(i + 2).min(c.len())].iter().collect();
        if let Some(op) = OPS2.iter().find(|o| **o == two) {
            out.push(Tok::Op(op));
            i += 2;
            continue;
        }
        let one = ch.to_string();
        if let Some(op) = OPS1.iter().find(|o| **o == one) {
            out.push(Tok::Op(op));
            i += 1;
            continue;
        }
        return Err(format!("unexpected character \"{ch}\""));
    }
    Ok(out)
}

#[derive(Debug, Clone)]
enum Ast {
    Num(String),
    Id(String),
    Neg(Box<Ast>),
    Call(String, Vec<Ast>),
    Bin(&'static str, Box<Ast>, Box<Ast>),
}

struct Parser {
    t: Vec<Tok>,
    p: usize,
}

impl Parser {
    fn peek_op(&self) -> Option<&'static str> {
        match self.t.get(self.p) {
            Some(Tok::Op(o)) => Some(o),
            _ => None,
        }
    }
    fn eat(&mut self, op: &str) -> Result<(), String> {
        if self.peek_op() == Some(op) {
            self.p += 1;
            Ok(())
        } else {
            Err(format!("expected \"{op}\""))
        }
    }
    fn binary(
        &mut self,
        ops: &[&'static str],
        next: fn(&mut Parser) -> Result<Ast, String>,
    ) -> Result<Ast, String> {
        let mut l = next(self)?;
        while let Some(o) = self.peek_op().filter(|o| ops.contains(o)) {
            self.p += 1;
            l = Ast::Bin(o, Box::new(l), Box::new(next(self)?));
        }
        Ok(l)
    }
    fn or(&mut self) -> Result<Ast, String> {
        self.binary(&["||"], Parser::and)
    }
    fn and(&mut self) -> Result<Ast, String> {
        self.binary(&["&&"], Parser::cmp)
    }
    fn cmp(&mut self) -> Result<Ast, String> {
        self.binary(&["<", ">", "<=", ">=", "==", "!="], Parser::add)
    }
    fn add(&mut self) -> Result<Ast, String> {
        self.binary(&["+", "-"], Parser::mul)
    }
    fn mul(&mut self) -> Result<Ast, String> {
        self.binary(&["*", "/", "%"], Parser::unary)
    }
    fn unary(&mut self) -> Result<Ast, String> {
        match self.peek_op() {
            Some("-") => {
                self.p += 1;
                Ok(Ast::Neg(Box::new(self.unary()?)))
            }
            Some("+") => {
                self.p += 1;
                self.unary()
            }
            _ => self.power(),
        }
    }
    fn power(&mut self) -> Result<Ast, String> {
        let b = self.atom()?;
        if self.peek_op() == Some("^") {
            self.p += 1;
            return Ok(Ast::Bin("^", Box::new(b), Box::new(self.unary()?)));
        }
        Ok(b)
    }
    fn atom(&mut self) -> Result<Ast, String> {
        let t = self
            .t
            .get(self.p)
            .cloned()
            .ok_or("unexpected end of expression")?;
        self.p += 1;
        match t {
            Tok::Num(n) => Ok(Ast::Num(n)),
            Tok::Id(id) => {
                if self.peek_op() == Some("(") {
                    self.p += 1;
                    let f = id.to_lowercase();
                    if !FUNCS.contains(&f.as_str()) {
                        return Err(format!("unknown function \"{id}\""));
                    }
                    let mut args = Vec::new();
                    if self.peek_op() != Some(")") {
                        args.push(self.or()?);
                        while self.peek_op() == Some(",") {
                            self.p += 1;
                            args.push(self.or()?);
                        }
                    }
                    self.eat(")")?;
                    Ok(Ast::Call(f, args))
                } else {
                    Ok(Ast::Id(id))
                }
            }
            Tok::Op("(") => {
                let e = self.or()?;
                self.eat(")")?;
                Ok(e)
            }
            Tok::Op(o) => Err(format!("unexpected \"{o}\"")),
        }
    }
}

const FUNCS: [&str; 11] = [
    "abs", "sqrt", "ln", "log10", "exp", "pow", "min", "max", "sum", "avg", "round",
];

pub struct Expr {
    ast: Ast,
}

impl Expr {
    pub fn parse(src: &str) -> Result<Expr, String> {
        let mut p = Parser {
            t: tokenize(src)?,
            p: 0,
        };
        let ast = p.or()?;
        if p.p != p.t.len() {
            return Err("unexpected trailing input".into());
        }
        Ok(Expr { ast })
    }

    /// Identifiers referenced by the expression, in order of first use.
    pub fn refs(&self) -> Vec<String> {
        let mut out = Vec::new();
        fn walk(a: &Ast, out: &mut Vec<String>) {
            match a {
                Ast::Id(s) => {
                    if !out.contains(s) {
                        out.push(s.clone())
                    }
                }
                Ast::Neg(x) => walk(x, out),
                Ast::Call(_, xs) => xs.iter().for_each(|x| walk(x, out)),
                Ast::Bin(_, l, r) => {
                    walk(l, out);
                    walk(r, out)
                }
                Ast::Num(_) => {}
            }
        }
        walk(&self.ast, &mut out);
        out
    }

    pub fn eval(&self, scope: &HashMap<String, Val>) -> Result<Val, String> {
        eval(&self.ast, scope)
    }
}

fn e(x: DecError) -> String {
    x.to_string()
}

fn via_f64(f: impl Fn(f64) -> f64, x: Val) -> Result<Val, String> {
    Ok(Val {
        d: Dec::from_f64(f(x.d.to_f64())).map_err(e)?,
        exact: false,
    })
}

fn eval(a: &Ast, scope: &HashMap<String, Val>) -> Result<Val, String> {
    match a {
        Ast::Num(n) => Ok(Val::exact(Dec::parse(n).map_err(e)?)),
        Ast::Id(id) => scope
            .get(id)
            .copied()
            .ok_or_else(|| format!("unknown reference \"{id}\"")),
        Ast::Neg(x) => {
            let v = eval(x, scope)?;
            Ok(Val {
                d: v.d.neg(),
                exact: v.exact,
            })
        }
        Ast::Call(f, args) => {
            let v: Vec<Val> = args
                .iter()
                .map(|x| eval(x, scope))
                .collect::<Result<_, _>>()?;
            let exact = v.iter().all(|x| x.exact);
            let need = |n: usize| {
                if v.len() < n {
                    Err(format!("{f}() needs {n} argument(s)"))
                } else {
                    Ok(())
                }
            };
            match f.as_str() {
                "abs" => {
                    need(1)?;
                    Ok(Val {
                        d: v[0].d.abs(),
                        exact,
                    })
                }
                "sqrt" => {
                    need(1)?;
                    if v[0].d.is_negative() {
                        return Err("square root of a negative number".into());
                    }
                    via_f64(f64::sqrt, v[0])
                }
                "ln" | "log10" => {
                    need(1)?;
                    if v[0].d <= Dec::ZERO {
                        return Err("logarithm of a non-positive number".into());
                    }
                    via_f64(if f == "ln" { f64::ln } else { f64::log10 }, v[0])
                }
                "exp" => {
                    need(1)?;
                    via_f64(f64::exp, v[0])
                }
                "pow" => {
                    need(2)?;
                    power(v[0], v[1])
                }
                "min" | "max" => {
                    need(1)?;
                    let mut best = v[0];
                    for x in &v[1..] {
                        if (f == "min" && x.d < best.d) || (f == "max" && x.d > best.d) {
                            best = *x;
                        }
                    }
                    Ok(Val { d: best.d, exact })
                }
                "sum" | "avg" => {
                    need(1)?;
                    let mut s = Dec::ZERO;
                    for x in &v {
                        s = s.add(x.d).map_err(e)?;
                    }
                    if f == "avg" {
                        s = s.div(Dec::from_int(v.len() as i64)).map_err(e)?;
                    }
                    Ok(Val { d: s, exact })
                }
                "round" => {
                    need(1)?;
                    let dp = match v.get(1) {
                        Some(x) => {
                            x.d.to_i64()
                                .filter(|n| (0..=18).contains(n))
                                .ok_or("round() needs 0–18 decimals")?
                                as u32
                        }
                        None => 0,
                    };
                    Ok(Val {
                        d: v[0].d.round_dp(dp, Rounding::HalfAwayFromZero).map_err(e)?,
                        exact,
                    })
                }
                _ => Err(format!("unknown function \"{f}\"")),
            }
        }
        Ast::Bin(op, l, r) => {
            let a = eval(l, scope)?;
            let b = eval(r, scope)?;
            let exact = a.exact && b.exact;
            let eq = || {
                if exact {
                    a.d == b.d
                } else {
                    let (x, y) = (a.d.to_f64(), b.d.to_f64());
                    (x - y).abs() <= 1e-9 * 1f64.max(x.abs()).max(y.abs())
                }
            };
            let d = match *op {
                "+" => a.d.add(b.d).map_err(e)?,
                "-" => a.d.sub(b.d).map_err(e)?,
                "*" => a.d.mul(b.d).map_err(e)?,
                "/" => a.d.div(b.d).map_err(e)?,
                "%" => a.d.rem(b.d).map_err(e)?,
                "^" => return power(a, b),
                "<" => return Ok(Val::bool(a.d < b.d, exact)),
                ">" => return Ok(Val::bool(a.d > b.d, exact)),
                "<=" => return Ok(Val::bool(a.d <= b.d, exact)),
                ">=" => return Ok(Val::bool(a.d >= b.d, exact)),
                "==" => return Ok(Val::bool(eq(), exact)),
                "!=" => return Ok(Val::bool(!eq(), exact)),
                "&&" => return Ok(Val::bool(!a.d.is_zero() && !b.d.is_zero(), exact)),
                "||" => return Ok(Val::bool(!a.d.is_zero() || !b.d.is_zero(), exact)),
                _ => return Err(format!("unknown operator {op}")),
            };
            Ok(Val { d, exact })
        }
    }
}

fn power(a: Val, b: Val) -> Result<Val, String> {
    if let Some(n) = b.d.to_i64().filter(|n| n.unsigned_abs() <= 64) {
        return Ok(Val {
            d: a.d.powi(n).map_err(e)?,
            exact: a.exact && b.exact,
        });
    }
    let r = a.d.to_f64().powf(b.d.to_f64());
    if !r.is_finite() {
        return Err("power is not a finite number".into());
    }
    Ok(Val {
        d: Dec::from_f64(r).map_err(e)?,
        exact: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ev(src: &str, vars: &[(&str, &str)]) -> Result<Val, String> {
        let scope = vars
            .iter()
            .map(|(k, v)| (k.to_string(), Val::exact(Dec::parse(v).unwrap())))
            .collect();
        Expr::parse(src)?.eval(&scope)
    }
    fn s(src: &str, vars: &[(&str, &str)]) -> String {
        ev(src, vars).unwrap().d.to_string()
    }

    #[test]
    fn precedence_and_functions() {
        assert_eq!(s("1 + 2 * 3", &[]), "7");
        assert_eq!(s("(1 + 2) * 3", &[]), "9");
        assert_eq!(s("-2 ^ 2", &[]), "-4");
        assert_eq!(s("2 ^ 3 ^ 2", &[]), "512");
        assert_eq!(
            s(
                "sum(F1, F2, F3)",
                &[("F1", "1.1"), ("F2", "2.2"), ("F3", "3.3")]
            ),
            "6.6"
        );
        assert_eq!(s("avg(1, 2)", &[]), "1.5");
        assert_eq!(s("round(14.245, 2)", &[]), "14.25");
        assert_eq!(s("max(3, 9, 4) - min(3, 9, 4)", &[]), "6");
        assert_eq!(s("7 % 3", &[]), "1");
    }

    #[test]
    fn financial_ratios_are_exact() {
        assert_eq!(
            s("F1 / F2 * 100", &[("F1", "812000"), ("F2", "5000000")]),
            "16.24"
        );
        assert_eq!(
            s("(C2 - C1) / C1 * 100", &[("C1", "9310"), ("C2", "10240")]),
            "9.9892588614393126"
        );
    }

    #[test]
    fn comparisons_and_logic() {
        assert_eq!(s("F1 > 10 && F1 < 20", &[("F1", "15")]), "1");
        assert_eq!(s("0.1 + 0.2 == 0.3", &[]), "1");
        assert_eq!(s("1 != 1", &[]), "0");
    }

    #[test]
    fn errors_are_reported() {
        assert!(ev("F9 + 1", &[]).unwrap_err().contains("unknown reference"));
        assert!(ev("1 / 0", &[]).unwrap_err().contains("division by zero"));
        assert!(ev("foo(1)", &[]).is_err());
        assert!(ev("(1 + 2", &[]).is_err());
        assert!(ev("1 + * 2", &[]).is_err());
        assert!(ev("1 $ 2", &[]).is_err());
    }

    #[test]
    fn inexact_functions_are_marked() {
        let v = ev("sqrt(2)", &[]).unwrap();
        assert!(!v.exact);
        assert!(ev("2 * 3", &[]).unwrap().exact);
        assert!(!ev("1.1 ^ 0.5", &[]).unwrap().exact);
    }

    #[test]
    fn references_in_order() {
        assert_eq!(
            Expr::parse("F2 + F1 - F2 * C3").unwrap().refs(),
            vec!["F2", "F1", "C3"]
        );
    }
}
