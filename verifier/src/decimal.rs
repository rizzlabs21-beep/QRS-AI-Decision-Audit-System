//! Exact base-10 fixed-point arithmetic for financial figures.
//!
//! A value is `m × 10^-s` with an `i128` mantissa and a scale of at most `MAX_SCALE` digits.
//! Addition, subtraction and multiplication are exact unless the result needs more than
//! `MAX_SCALE` decimals, in which case it is rounded half-to-even. Division is rounded
//! half-to-even to `MAX_SCALE` decimals. Every operation is checked: an overflow is reported
//! as an error, never wrapped or silently saturated.

use std::cmp::Ordering;
use std::fmt;

/// Decimals kept after division or a long multiplication.
pub const MAX_SCALE: u32 = 18;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecError {
    Parse(String),
    Overflow,
    DivByZero,
    Domain(String),
}

impl fmt::Display for DecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DecError::Parse(s) => write!(f, "invalid number \"{s}\""),
            DecError::Overflow => write!(f, "value out of range"),
            DecError::DivByZero => write!(f, "division by zero"),
            DecError::Domain(s) => write!(f, "{s}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rounding {
    /// Banker's rounding: ties go to the even digit (used for internal division).
    HalfEven,
    /// Commercial rounding: ties go away from zero (used for `round()` in formulas).
    HalfAwayFromZero,
}

#[derive(Clone, Copy, Debug)]
pub struct Dec {
    m: i128,
    s: u32,
}

fn pow10(n: u32) -> Result<i128, DecError> {
    10i128.checked_pow(n).ok_or(DecError::Overflow)
}

/// Integer division `n / d` rounded with `mode`.
fn div_round(n: i128, d: i128, mode: Rounding) -> Result<i128, DecError> {
    if d == 0 {
        return Err(DecError::DivByZero);
    }
    let q = n / d;
    let r = n % d;
    if r == 0 {
        return Ok(q);
    }
    let twice = r.unsigned_abs().checked_mul(2).ok_or(DecError::Overflow)?;
    let den = d.unsigned_abs();
    let away = match twice.cmp(&den) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => match mode {
            Rounding::HalfAwayFromZero => true,
            Rounding::HalfEven => q % 2 != 0,
        },
    };
    if !away {
        return Ok(q);
    }
    let neg = (n < 0) != (d < 0);
    if neg {
        q.checked_sub(1)
    } else {
        q.checked_add(1)
    }
    .ok_or(DecError::Overflow)
}

// The arithmetic methods return Result (overflow and division by zero are errors), so the
// std operator traits, which cannot fail, are deliberately not implemented.
#[allow(clippy::should_implement_trait)]
impl Dec {
    pub const ZERO: Dec = Dec { m: 0, s: 0 };
    pub const ONE: Dec = Dec { m: 1, s: 0 };

    pub fn from_int(v: i64) -> Dec {
        Dec { m: v as i128, s: 0 }
    }

    /// `m × 10^-s`, e.g. `Dec::new(5, 1)` is 0.5.
    pub fn new(m: i128, s: u32) -> Result<Dec, DecError> {
        Dec { m, s }.limit_scale(Rounding::HalfEven)
    }

    /// Parses a plain decimal literal such as `-1234.50`, `1e6` or `2.5E-3`.
    pub fn parse(src: &str) -> Result<Dec, DecError> {
        let t = src.trim();
        let bad = || DecError::Parse(src.to_string());
        if t.is_empty() {
            return Err(bad());
        }
        let (mant, exp) = match t.find(['e', 'E']) {
            Some(i) => (&t[..i], t[i + 1..].parse::<i32>().map_err(|_| bad())?),
            None => (t, 0),
        };
        let (neg, body) = match mant.as_bytes().first() {
            Some(b'-') => (true, &mant[1..]),
            Some(b'+') => (false, &mant[1..]),
            _ => (false, mant),
        };
        let (ip, fp) = match body.find('.') {
            Some(i) => (&body[..i], &body[i + 1..]),
            None => (body, ""),
        };
        if (ip.is_empty() && fp.is_empty())
            || !ip.bytes().all(|b| b.is_ascii_digit())
            || !fp.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(bad());
        }
        let digits = format!("{ip}{fp}");
        let digits = digits.trim_start_matches('0');
        let mut scale: i64 = fp.len() as i64 - exp as i64;
        // drop trailing zeros early so long literals such as 1000…000 still fit
        let mut digits = digits.to_string();
        while scale > 0 && digits.ends_with('0') {
            digits.pop();
            scale -= 1;
        }
        let mut m: i128 = 0;
        for b in digits.bytes() {
            m = m
                .checked_mul(10)
                .and_then(|x| x.checked_add((b - b'0') as i128))
                .ok_or(DecError::Overflow)?;
        }
        if scale < 0 {
            m = m
                .checked_mul(pow10((-scale) as u32)?)
                .ok_or(DecError::Overflow)?;
            scale = 0;
        }
        if scale > 60 {
            // far below the smallest representable step: rounds to zero
            return Ok(Dec::ZERO);
        }
        let d = Dec {
            m: if neg { -m } else { m },
            s: scale as u32,
        };
        Ok(d.limit_scale(Rounding::HalfEven)?.normalized())
    }

    /// Converts a finite binary float through its shortest exact decimal representation.
    pub fn from_f64(x: f64) -> Result<Dec, DecError> {
        if !x.is_finite() {
            return Err(DecError::Domain("result is not a finite number".into()));
        }
        Dec::parse(&format!("{x:e}"))
    }

    pub fn to_f64(self) -> f64 {
        self.to_string().parse::<f64>().unwrap_or(f64::NAN)
    }

    fn limit_scale(self, mode: Rounding) -> Result<Dec, DecError> {
        if self.s <= MAX_SCALE {
            return Ok(self);
        }
        let k = self.s - MAX_SCALE;
        // a scale beyond i128 range means the value is below 10^-38: it rounds to zero
        let m = match pow10(k) {
            Ok(p) => div_round(self.m, p, mode)?,
            Err(_) => 0,
        };
        Ok(Dec { m, s: MAX_SCALE })
    }

    /// Removes trailing fractional zeros (1.2500 → 1.25). The value is unchanged.
    pub fn normalized(self) -> Dec {
        let mut d = self;
        while d.s > 0 && d.m % 10 == 0 {
            d.m /= 10;
            d.s -= 1;
        }
        if d.m == 0 {
            d.s = 0;
        }
        d
    }

    fn rescale_up(self, s: u32) -> Result<i128, DecError> {
        self.m
            .checked_mul(pow10(s - self.s)?)
            .ok_or(DecError::Overflow)
    }

    fn aligned(a: Dec, b: Dec) -> Result<(i128, i128, u32), DecError> {
        let s = a.s.max(b.s);
        Ok((a.rescale_up(s)?, b.rescale_up(s)?, s))
    }

    pub fn add(self, o: Dec) -> Result<Dec, DecError> {
        let (a, b, s) = Dec::aligned(self, o)?;
        Ok(Dec {
            m: a.checked_add(b).ok_or(DecError::Overflow)?,
            s,
        }
        .normalized())
    }

    pub fn sub(self, o: Dec) -> Result<Dec, DecError> {
        self.add(o.neg())
    }

    pub fn mul(self, o: Dec) -> Result<Dec, DecError> {
        let a = self.normalized();
        let b = o.normalized();
        let m = a.m.checked_mul(b.m).ok_or(DecError::Overflow)?;
        Ok(Dec { m, s: a.s + b.s }
            .limit_scale(Rounding::HalfEven)?
            .normalized())
    }

    pub fn div(self, o: Dec) -> Result<Dec, DecError> {
        let a = self.normalized();
        let b = o.normalized();
        if b.m == 0 {
            return Err(DecError::DivByZero);
        }
        // a/b = (a.m / b.m) × 10^(b.s − a.s); compute with MAX_SCALE decimals
        let shift = MAX_SCALE as i64 + b.s as i64 - a.s as i64;
        let (n, d) = if shift >= 0 {
            (
                a.m.checked_mul(pow10(shift as u32)?)
                    .ok_or(DecError::Overflow)?,
                b.m,
            )
        } else {
            (
                a.m,
                b.m.checked_mul(pow10((-shift) as u32)?)
                    .ok_or(DecError::Overflow)?,
            )
        };
        Ok(Dec {
            m: div_round(n, d, Rounding::HalfEven)?,
            s: MAX_SCALE,
        }
        .normalized())
    }

    /// Remainder with the sign of the dividend (same convention as JavaScript's `%`).
    pub fn rem(self, o: Dec) -> Result<Dec, DecError> {
        let (a, b, s) = Dec::aligned(self, o)?;
        if b == 0 {
            return Err(DecError::DivByZero);
        }
        Ok(Dec { m: a % b, s }.normalized())
    }

    pub fn neg(self) -> Dec {
        Dec {
            m: -self.m,
            s: self.s,
        }
    }

    pub fn abs(self) -> Dec {
        Dec {
            m: self.m.abs(),
            s: self.s,
        }
    }

    pub fn is_zero(self) -> bool {
        self.m == 0
    }

    pub fn is_negative(self) -> bool {
        self.m < 0
    }

    pub fn is_integer(self) -> bool {
        self.normalized().s == 0
    }

    /// The value as an integer, if it is one and fits in an i64.
    pub fn to_i64(self) -> Option<i64> {
        let n = self.normalized();
        if n.s != 0 {
            return None;
        }
        i64::try_from(n.m).ok()
    }

    /// Rounds to `dp` decimals.
    pub fn round_dp(self, dp: u32, mode: Rounding) -> Result<Dec, DecError> {
        if self.s <= dp {
            return Ok(self);
        }
        let p = pow10(self.s - dp)?;
        Ok(Dec {
            m: div_round(self.m, p, mode)?,
            s: dp,
        }
        .normalized())
    }

    /// Integer powers are exact (subject to the scale limit); |n| ≤ 64.
    pub fn powi(self, n: i64) -> Result<Dec, DecError> {
        if n.unsigned_abs() > 64 {
            return Err(DecError::Domain("exponent too large".into()));
        }
        let mut r = Dec::ONE;
        for _ in 0..n.unsigned_abs() {
            r = r.mul(self)?;
        }
        if n < 0 {
            Dec::ONE.div(r)
        } else {
            Ok(r)
        }
    }

    /// Decimals shown when the value is written out normally (trailing zeros removed).
    pub fn decimals(self) -> u32 {
        self.normalized().s
    }

    /// The smallest step the figure was written to.
    ///
    /// * With decimals, it is one unit of the last decimal: 14.24 → 0.01.
    /// * A whole number counts its trailing zeros as rounding, but keeps at least four
    ///   significant digits: 3,830,000 → 1,000; 812,000 → 100; 4,000,000 → 1,000; 2,830 → 1.
    pub fn precision_unit(self) -> Dec {
        let n = self.normalized();
        if n.s > 0 {
            return Dec { m: 1, s: n.s };
        }
        let digits = n.m.unsigned_abs().to_string();
        let tz = digits.len() - digits.trim_end_matches('0').len();
        let k = tz.min(digits.len().saturating_sub(4)) as u32;
        Dec {
            m: pow10(k).unwrap_or(1),
            s: 0,
        }
    }

    /// Half of `precision_unit`: the largest difference that rounding alone can explain.
    pub fn rounding_tolerance(self) -> Dec {
        let u = self.precision_unit();
        Dec {
            m: u.m * 5,
            s: u.s + 1,
        }
        .normalized()
    }
}

impl PartialEq for Dec {
    fn eq(&self, o: &Dec) -> bool {
        self.cmp(o) == Ordering::Equal
    }
}
impl Eq for Dec {}

impl PartialOrd for Dec {
    fn partial_cmp(&self, o: &Dec) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

impl Ord for Dec {
    fn cmp(&self, o: &Dec) -> Ordering {
        match Dec::aligned(*self, *o) {
            Ok((a, b, _)) => a.cmp(&b),
            // alignment can only overflow for values of very different magnitude: compare as floats
            Err(_) => self
                .to_f64()
                .partial_cmp(&o.to_f64())
                .unwrap_or(Ordering::Equal),
        }
    }
}

impl fmt::Display for Dec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let n = self.normalized();
        let neg = n.m < 0;
        let digits = n.m.unsigned_abs().to_string();
        let s = n.s as usize;
        let body = if s == 0 {
            digits
        } else if digits.len() > s {
            format!(
                "{}.{}",
                &digits[..digits.len() - s],
                &digits[digits.len() - s..]
            )
        } else {
            format!("0.{}{}", "0".repeat(s - digits.len()), digits)
        };
        write!(f, "{}{}", if neg { "-" } else { "" }, body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn d(s: &str) -> Dec {
        Dec::parse(s).unwrap()
    }

    #[test]
    fn parses_and_prints_exactly() {
        assert_eq!(d("1234.50").to_string(), "1234.5");
        assert_eq!(d("-0.000123").to_string(), "-0.000123");
        assert_eq!(d("1e6").to_string(), "1000000");
        assert_eq!(d("2.5E-3").to_string(), "0.0025");
        assert!(Dec::parse("1.2.3").is_err());
        assert!(Dec::parse("12a").is_err());
        assert!(Dec::parse("").is_err());
    }

    #[test]
    fn no_binary_float_drift() {
        // 0.1 + 0.2 is exactly 0.3 in decimal arithmetic (it is 0.30000000000000004 in binary)
        assert_eq!(d("0.1").add(d("0.2")).unwrap(), d("0.3"));
        let mut s = Dec::ZERO;
        for _ in 0..1000 {
            s = s.add(d("0.01")).unwrap();
        }
        assert_eq!(s, d("10"));
    }

    #[test]
    fn division_rounds_half_even() {
        assert_eq!(
            d("1").div(d("3")).unwrap().to_string(),
            "0.333333333333333333"
        );
        assert_eq!(
            d("2").div(d("3")).unwrap().to_string(),
            "0.666666666666666667"
        );
        assert_eq!(d("812000").div(d("5000000")).unwrap(), d("0.1624"));
        assert_eq!(d("1").div(d("0")), Err(DecError::DivByZero));
    }

    #[test]
    fn rounding_modes() {
        assert_eq!(d("2.5").round_dp(0, Rounding::HalfEven).unwrap(), d("2"));
        assert_eq!(
            d("2.5").round_dp(0, Rounding::HalfAwayFromZero).unwrap(),
            d("3")
        );
        assert_eq!(
            d("-2.5").round_dp(0, Rounding::HalfAwayFromZero).unwrap(),
            d("-3")
        );
        assert_eq!(
            d("14.245").round_dp(2, Rounding::HalfAwayFromZero).unwrap(),
            d("14.25")
        );
    }

    #[test]
    fn overflow_is_an_error() {
        let big = d("1e30");
        assert_eq!(big.mul(big), Err(DecError::Overflow));
    }

    #[test]
    fn precision_of_written_figures() {
        assert_eq!(d("14.24").rounding_tolerance(), d("0.005"));
        assert_eq!(d("3830000").rounding_tolerance(), d("500"));
        assert_eq!(d("812000").rounding_tolerance(), d("50"));
        assert_eq!(d("2830").rounding_tolerance(), d("0.5"));
        assert_eq!(d("6405000").rounding_tolerance(), d("500"));
        assert_eq!(d("16").rounding_tolerance(), d("0.5"));
    }

    #[test]
    fn powers() {
        assert_eq!(d("1.1").powi(2).unwrap(), d("1.21"));
        assert_eq!(d("2").powi(-2).unwrap(), d("0.25"));
    }
}
