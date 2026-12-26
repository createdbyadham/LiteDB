//! Cell values on their way to the webview.
//!
//! JSON has one number type, and JavaScript reads it as a double. Anything that
//! would lose precision there travels as a string instead, so an edit or delete
//! keyed on a large id still names the right row.

use base64::Engine as _;
use serde_json::{json, Value};

/// Largest integer a JavaScript number holds exactly.
pub const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// Blobs larger than this arrive as their size only, unless the caller asks
/// for full values (exports). A page of 100 rows of images would otherwise
/// cross the IPC boundary as hundreds of megabytes of base64 to show a size.
pub const BLOB_INLINE_LIMIT: usize = 256 * 1024;

pub fn int_value(v: i64) -> Value {
    if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&v) {
        Value::Number(v.into())
    } else {
        Value::String(v.to_string())
    }
}

/// NaN and the infinities have no JSON form. They used to become NULL, which
/// misreports a real value; send the spelling Postgres itself uses.
pub fn float_value(v: f64) -> Value {
    match serde_json::Number::from_f64(v) {
        Some(n) => Value::Number(n),
        None if v.is_nan() => Value::String("NaN".into()),
        None if v > 0.0 => Value::String("Infinity".into()),
        None => Value::String("-Infinity".into()),
    }
}

/// `real` is float4. Casting it with `as f64` keeps the extra bits, so `0.1`
/// reaches the grid as `0.10000000149011612`. Display is the shortest decimal
/// that round-trips the f32; that decimal, read as f64, is what JSON can hold.
/// NaN and the infinities still go through `float_value`.
pub fn float32_value(v: f32) -> Value {
    match v.to_string().parse::<f64>() {
        Ok(n) => float_value(n),
        Err(_) => float_value(v as f64),
    }
}

pub fn blob_value(bytes: &[u8], full: bool) -> Value {
    if full || bytes.len() <= BLOB_INLINE_LIMIT {
        json!({
            "$blob": base64::engine::general_purpose::STANDARD.encode(bytes),
            "size": bytes.len(),
        })
    } else {
        blob_size(bytes.len())
    }
}

/// A blob that is not sent, only how large it is.
pub fn blob_size(size: usize) -> Value {
    json!({ "$blob": Value::Null, "size": size })
}

/// Days since 1970-01-01 as 'YYYY-MM-DD', by Howard Hinnant's `civil_from_days`.
pub fn date_text(day: i64) -> String {
    let z = day + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted = (5 * day_of_year + 2) / 153;
    let date = day_of_year - (153 * shifted + 2) / 5 + 1;
    let month = if shifted < 10 {
        shifted + 3
    } else {
        shifted - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{date:02}")
}

/// 'HH:MM:SS[.fff]' from the time since midnight in units of 10^-scale seconds.
pub fn time_text(increments: u64, scale: u8) -> String {
    let unit = 10u64.pow(scale.into());
    let seconds = increments / unit;
    let fraction = increments % unit;
    let mut text = format!(
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    );
    if fraction > 0 {
        let digits = format!("{fraction:0width$}", width = usize::from(scale));
        text.push('.');
        text.push_str(digits.trim_end_matches('0'));
    }
    text
}

/// The other way: a date to days since 1970-01-01.
pub fn day_number(year: i64, month: i64, date: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let shifted = (month + 9) % 12;
    let day_of_year = (153 * shifted + 2) / 5 + date - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// Minutes from UTC as '+02:00'.
pub fn offset_text(minutes: i64) -> String {
    let sign = if minutes < 0 { '-' } else { '+' };
    let minutes = minutes.abs();
    format!("{sign}{:02}:{:02}", minutes / 60, minutes % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integers_beyond_2_pow_53_travel_as_strings() {
        assert_eq!(int_value(42), json!(42));
        assert_eq!(int_value(MAX_SAFE_INTEGER), json!(MAX_SAFE_INTEGER));
        assert_eq!(
            int_value(MAX_SAFE_INTEGER + 1),
            json!((MAX_SAFE_INTEGER + 1).to_string())
        );
        assert_eq!(int_value(i64::MIN), json!(i64::MIN.to_string()));
    }

    #[test]
    fn non_finite_floats_are_named_not_nulled() {
        assert_eq!(float_value(1.5), json!(1.5));
        assert_eq!(float_value(f64::NAN), json!("NaN"));
        assert_eq!(float_value(f64::INFINITY), json!("Infinity"));
        assert_eq!(float_value(f64::NEG_INFINITY), json!("-Infinity"));
    }

    #[test]
    fn real_float4_uses_the_shortest_round_trip_decimal() {
        assert_eq!(float32_value(0.1), json!(0.1));
        assert_ne!(float_value(0.1f32 as f64), json!(0.1));
        for value in [0.1f32, -0.1, 0.3, 1.0, -2.5, 1.0e-20, 3.4028234e38] {
            let parsed = float32_value(value).as_f64().expect("finite") as f32;
            assert_eq!(parsed, value, "{value}");
        }
        assert_eq!(float32_value(f32::NAN), json!("NaN"));
        assert_eq!(float32_value(f32::INFINITY), json!("Infinity"));
        assert_eq!(float32_value(f32::NEG_INFINITY), json!("-Infinity"));
    }

    #[test]
    fn large_blobs_send_their_size_only() {
        let small = blob_value(b"hi", false);
        assert_eq!(small["$blob"], json!("aGk="));
        assert_eq!(small["size"], json!(2));

        let big = vec![0u8; BLOB_INLINE_LIMIT + 1];
        let summary = blob_value(&big, false);
        assert!(summary["$blob"].is_null());
        assert_eq!(summary["size"], json!(BLOB_INLINE_LIMIT + 1));
        assert!(blob_value(&big, true)["$blob"].is_string());
    }

    #[test]
    fn dates_and_times_are_text_with_what_is_not_zero() {
        for (day, text) in [
            (0, "1970-01-01"),
            (-1, "1969-12-31"),
            (11_016, "2000-02-29"),
            (-25_567, "1900-01-01"),
            (-719_162, "0001-01-01"),
            (2_932_896, "9999-12-31"),
        ] {
            assert_eq!(date_text(day), text);
            let part = |range: std::ops::Range<usize>| text[range].parse::<i64>().unwrap();
            assert_eq!(day_number(part(0..4), part(5..7), part(8..10)), day);
        }
        assert_eq!(time_text(0, 7), "00:00:00");
        assert_eq!(time_text(863_999_999_999, 7), "23:59:59.9999999");
        assert_eq!(time_text(36_610_500, 3), "10:10:10.5");
        assert_eq!(time_text(1_005, 3), "00:00:01.005");
        assert_eq!(offset_text(-210), "-03:30");
        assert_eq!(offset_text(0), "+00:00");
    }
}
