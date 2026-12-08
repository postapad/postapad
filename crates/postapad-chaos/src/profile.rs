//! Fault profiles: named presets plus a JSON config file format.

use serde_json::Value;

/// All fault parameters. Times are milliseconds, probabilities are `0.0..=1.0`.
#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub name: String,
    /// Base one-way latency, uniform in `[min, max]`.
    pub latency_ms: (u64, u64),
    /// Extra random delay `[0, jitter_ms]` per message.
    pub jitter_ms: u64,
    pub loss: f64,
    pub dup: f64,
    pub reorder: f64,
    /// Extra delay applied to a reordered message so it can overtake or be overtaken.
    pub reorder_extra_ms: (u64, u64),
    /// Gap between periodic disconnects, uniform in `[min, max]`; `None` disables them.
    pub disconnect_every_ms: Option<(u64, u64)>,
    /// How long each periodic disconnect lasts.
    pub disconnect_for_ms: (u64, u64),
    /// One long outage as `(start_ms, length_ms)` from schedule start.
    pub outage: Option<(u64, u64)>,
    /// Throughput cap in bits per second.
    pub bandwidth_bps: Option<u64>,
    /// How far ahead the disconnect schedule is generated.
    pub horizon_ms: u64,
}

impl Profile {
    /// No faults at all (a pass-through).
    #[must_use]
    pub fn clean() -> Self {
        Self {
            name: "clean".into(),
            latency_ms: (0, 0),
            jitter_ms: 0,
            loss: 0.0,
            dup: 0.0,
            reorder: 0.0,
            reorder_extra_ms: (0, 0),
            disconnect_every_ms: None,
            disconnect_for_ms: (0, 0),
            outage: None,
            bandwidth_bps: None,
            horizon_ms: 600_000,
        }
    }

    /// The M6 acceptance profile: latency 20-300 ms, loss 3 %, dup 1 %, reorder 2 %, a cut every
    /// 3-15 s lasting 0.5-10 s, one 90 s outage, 256 kbit/s.
    #[must_use]
    pub fn standard() -> Self {
        Self {
            name: "standard".into(),
            latency_ms: (20, 300),
            jitter_ms: 30,
            loss: 0.03,
            dup: 0.01,
            reorder: 0.02,
            reorder_extra_ms: (50, 400),
            disconnect_every_ms: Some((3_000, 15_000)),
            disconnect_for_ms: (500, 10_000),
            outage: Some((30_000, 90_000)),
            bandwidth_bps: Some(256_000),
            horizon_ms: 600_000,
        }
    }

    /// Short, frequent cuts with no loss; quick for e2e resume checks.
    #[must_use]
    pub fn flaky() -> Self {
        Self {
            name: "flaky".into(),
            latency_ms: (5, 60),
            disconnect_every_ms: Some((1_000, 4_000)),
            disconnect_for_ms: (200, 1_500),
            ..Self::clean()
        }
    }

    #[must_use]
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "clean" => Some(Self::clean()),
            "standard" => Some(Self::standard()),
            "flaky" => Some(Self::flaky()),
            _ => None,
        }
    }

    /// Parse a JSON config. Unset fields come from `"base"` (a preset name, default `clean`).
    ///
    /// Keys: `base`, `name`, `latency_ms: [min,max]`, `jitter_ms`, `loss`, `dup`, `reorder`,
    /// `reorder_extra_ms: [min,max]`, `disconnect_every_ms: [min,max]|null`,
    /// `disconnect_for_ms: [min,max]`, `outage: [start,length]|null`, `bandwidth_bps: n|null`,
    /// `horizon_ms`. Unknown keys are rejected so typos do not silently disable a fault.
    ///
    /// # Errors
    /// Returns a message for malformed JSON, unknown keys or out-of-range values.
    pub fn from_json(text: &str) -> Result<Self, String> {
        let v: Value = serde_json::from_str(text).map_err(|e| format!("bad profile JSON: {e}"))?;
        let obj = v.as_object().ok_or("profile must be a JSON object")?;
        let mut p = match obj.get("base") {
            None => Self::clean(),
            Some(b) => {
                let n = b.as_str().ok_or("base must be a string")?;
                Self::named(n).ok_or_else(|| format!("unknown base profile {n}"))?
            }
        };
        for (k, val) in obj {
            match k.as_str() {
                "base" => {}
                "name" => p.name = val.as_str().ok_or("name must be a string")?.to_string(),
                "latency_ms" => p.latency_ms = pair(k, val)?,
                "jitter_ms" => p.jitter_ms = uint(k, val)?,
                "loss" => p.loss = prob(k, val)?,
                "dup" => p.dup = prob(k, val)?,
                "reorder" => p.reorder = prob(k, val)?,
                "reorder_extra_ms" => p.reorder_extra_ms = pair(k, val)?,
                "disconnect_every_ms" => {
                    p.disconnect_every_ms = if val.is_null() {
                        None
                    } else {
                        Some(pair(k, val)?)
                    };
                }
                "disconnect_for_ms" => p.disconnect_for_ms = pair(k, val)?,
                "outage" => {
                    p.outage = if val.is_null() {
                        None
                    } else {
                        Some(pair(k, val)?)
                    }
                }
                "bandwidth_bps" => {
                    p.bandwidth_bps = if val.is_null() {
                        None
                    } else {
                        let n = uint(k, val)?;
                        if n == 0 {
                            return Err("bandwidth_bps must be > 0".into());
                        }
                        Some(n)
                    };
                }
                "horizon_ms" => p.horizon_ms = uint(k, val)?,
                _ => return Err(format!("unknown profile key {k}")),
            }
        }
        if let Some((lo, _)) = p.disconnect_every_ms
            && lo == 0
        {
            return Err("disconnect_every_ms minimum must be > 0".into());
        }
        Ok(p)
    }
}

fn uint(key: &str, v: &Value) -> Result<u64, String> {
    v.as_u64()
        .ok_or_else(|| format!("{key} must be a non-negative integer"))
}

fn prob(key: &str, v: &Value) -> Result<f64, String> {
    match v.as_f64() {
        Some(x) if (0.0..=1.0).contains(&x) => Ok(x),
        _ => Err(format!("{key} must be a number between 0 and 1")),
    }
}

fn pair(key: &str, v: &Value) -> Result<(u64, u64), String> {
    let bad = || format!("{key} must be [min, max] with min <= max");
    let a = v.as_array().filter(|a| a.len() == 2).ok_or_else(bad)?;
    let (lo, hi) = (
        a[0].as_u64().ok_or_else(bad)?,
        a[1].as_u64().ok_or_else(bad)?,
    );
    if lo > hi && !matches!(key, "outage") {
        return Err(bad());
    }
    Ok((lo, hi))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_resolve() {
        assert!(Profile::named("standard").is_some());
        assert!(Profile::named("nope").is_none());
    }

    #[test]
    fn json_overrides_base() {
        let p = Profile::from_json(r#"{"base":"standard","loss":0.5,"outage":null}"#).unwrap();
        assert!((p.loss - 0.5).abs() < f64::EPSILON);
        assert_eq!(p.outage, None);
        assert_eq!(p.latency_ms, (20, 300));
    }

    #[test]
    fn json_rejects_typos_and_bad_values() {
        assert!(Profile::from_json(r#"{"lossy":0.1}"#).is_err());
        assert!(Profile::from_json(r#"{"loss":2}"#).is_err());
        assert!(Profile::from_json(r#"{"latency_ms":[9,1]}"#).is_err());
        assert!(Profile::from_json("[]").is_err());
    }
}
