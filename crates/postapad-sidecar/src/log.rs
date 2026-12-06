//! stderr log: one JSON object per line. Never logs note text, names, paths or queries (section 2.2).

use std::fmt;
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// Wraps a value that must never reach a log. `Debug` and `Display` print `***`.
pub struct Redacted<T>(pub T);

impl<T> fmt::Debug for Redacted<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}
impl<T> fmt::Display for Redacted<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Error,
    Warn,
    Info,
    Debug,
}

impl Level {
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "error" => Some(Self::Error),
            "warn" => Some(Self::Warn),
            "info" => Some(Self::Info),
            "debug" => Some(Self::Debug),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }
}

type Sink = Arc<Mutex<Box<dyn Write + Send>>>;

#[derive(Clone)]
pub struct Logger {
    level: Level,
    sink: Sink,
}

impl Logger {
    #[must_use]
    pub fn new(level: Level, out: Box<dyn Write + Send>) -> Self {
        Self {
            level,
            sink: Arc::new(Mutex::new(out)),
        }
    }

    /// A logger that writes nothing.
    #[must_use]
    pub fn silent() -> Self {
        Self::new(Level::Error, Box::new(std::io::sink()))
    }

    #[must_use]
    pub fn stderr(level: Level) -> Self {
        Self::new(level, Box::new(std::io::stderr()))
    }

    /// Writes one line. `fields` may hold ids, counts, sizes, durations, method names and error
    /// codes; callers pass nothing else.
    pub fn log(&self, level: Level, msg: &str, fields: &[(&str, Value)]) {
        if level > self.level {
            return;
        }
        let at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let map: Map<String, Value> = fields
            .iter()
            .map(|(k, v)| ((*k).to_string(), v.clone()))
            .collect();
        let line = json!({"at": at as u64, "level": level.name(), "msg": msg, "fields": map});
        if let Ok(mut out) = self.sink.lock() {
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacted_prints_stars() {
        let r = Redacted("my secret note");
        assert_eq!(format!("{r} {r:?}"), "*** ***");
    }

    #[test]
    fn level_filters_and_lines_are_json() {
        #[derive(Clone)]
        struct Buf(Arc<Mutex<Vec<u8>>>);
        impl Write for Buf {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let buf = Buf(Arc::default());
        let log = Logger::new(Level::Info, Box::new(buf.clone()));
        log.log(Level::Debug, "hidden", &[]);
        log.log(Level::Info, "shown", &[("count", json!(3))]);
        let text = String::from_utf8(buf.0.lock().unwrap().clone()).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 1);
        let v: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(v["msg"], "shown");
        assert_eq!(v["fields"]["count"], 3);
        assert_eq!(v["level"], "info");
    }
}
