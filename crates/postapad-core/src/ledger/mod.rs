//! Tamper-evident history ledger, format version 1: the Rust twin of the TypeScript ledger core.
//!
//! The contract is `docs/LEDGER.md`; the shared vectors in `fixtures/ledger/` are the oracle both
//! implementations must pass. No I/O: ledger bytes and revision texts in, lines and reports out.

mod verify;

use std::collections::{BTreeMap, BTreeSet};

pub use verify::{
    BrokenAt, Chain, Item, LedgerFile, NoteInput, Report, RevisionInput, VaultLedger, VaultReport,
    VerifyInput, read_chain, verify_ledger, verify_vault,
};

use crate::format::ulid::ULID_ALPHABET;
use crate::sha256::{hex, sha256};

/// `prevHash` of line 0 (section 3.3).
pub const ZERO_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
/// Largest `seq` and `atMs` (2^53 - 1, section 3.2).
pub const MAX_NUMBER: u64 = (1 << 53) - 1;
/// Author token of a `prune` or `purge` line that a catch-up wrote after the history was not
/// recording (section 4.5).
pub const LATE_AUTHOR: &str = "late";
/// First word of a receipt line (section 5.1).
pub const RECEIPT_PREFIX: &str = "postapad-ledger";

/// Kind of an entry (section 4.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Genesis,
    Save,
    BeforeRestore,
    Restore,
    Backfill,
    Prune,
    Purge,
}

impl Kind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Genesis => "genesis",
            Kind::Save => "save",
            Kind::BeforeRestore => "before-restore",
            Kind::Restore => "restore",
            Kind::Backfill => "backfill",
            Kind::Prune => "prune",
            Kind::Purge => "purge",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Kind> {
        Some(match s {
            "genesis" => Kind::Genesis,
            "save" => Kind::Save,
            "before-restore" => Kind::BeforeRestore,
            "restore" => Kind::Restore,
            "backfill" => Kind::Backfill,
            "prune" => Kind::Prune,
            "purge" => Kind::Purge,
            _ => return None,
        })
    }

    /// `prune` and `purge` take a revision or a note out of the standing history.
    #[must_use]
    pub fn is_removal(self) -> bool {
        matches!(self, Kind::Prune | Kind::Purge)
    }

    /// `save`, `before-restore`, `restore` and `backfill` record a revision and its text hash.
    #[must_use]
    pub fn is_content(self) -> bool {
        matches!(
            self,
            Kind::Save | Kind::BeforeRestore | Kind::Restore | Kind::Backfill
        )
    }
}

/// One verified line of a ledger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub seq: u64,
    pub at_ms: u64,
    pub kind: Kind,
    /// The note, or the ledger id in the genesis line.
    pub note_id: String,
    pub rev_id: Option<String>,
    pub content_sha256: Option<String>,
    pub author: Option<String>,
    /// SHA-256 of the line without its LF.
    pub entry_hash: String,
}

/// `(seq, entryHash)` of the last line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub seq: u64,
    pub entry_hash: String,
}

/// Entry hash of a line given without its LF (section 3.3).
#[must_use]
pub fn entry_hash(line: &[u8]) -> String {
    hex(&sha256(line))
}

/// Content hash of a revision's text: its exact bytes (section 3.4).
#[must_use]
pub fn content_hash(text: &[u8]) -> String {
    hex(&sha256(text))
}

// ---- field patterns (section 3.2) ----

/// Canonical decimal, at most 2^53 - 1.
fn number(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 16 || !b.iter().all(u8::is_ascii_digit) {
        return None;
    }
    if b[0] == b'0' && b.len() > 1 {
        return None;
    }
    s.parse::<u64>().ok().filter(|n| *n <= MAX_NUMBER)
}

/// Upper-case ULID: `[0-7][0-9A-HJKMNP-TV-Z]{25}`.
#[must_use]
pub fn is_ledger_ulid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 26
        && (b'0'..=b'7').contains(&b[0])
        && b[1..].iter().all(|c| ULID_ALPHABET.contains(c))
}

/// `[A-Za-z0-9._-]{1,64}`, not exactly `-`.
#[must_use]
pub fn is_rev_id(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s != "-"
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn is_author(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

/// `PL` followed by a canonical positive number (section 3.5).
fn is_version_tag(s: &str) -> bool {
    s.strip_prefix("PL").is_some_and(|n| {
        let b = n.as_bytes();
        !b.is_empty() && (b'1'..=b'9').contains(&b[0]) && b.iter().all(u8::is_ascii_digit)
    })
}

/// `None` for the no-value spelling `-`.
fn opt(s: &str) -> Option<&str> {
    (s != "-").then_some(s)
}

/// The fields of a well-formed `PL1` line.
pub(crate) struct Fields<'a> {
    pub seq: u64,
    pub at: u64,
    pub kind: Kind,
    pub note: &'a str,
    pub rev: Option<&'a str>,
    pub sha: Option<&'a str>,
    pub author: Option<&'a str>,
    pub prev: &'a str,
}

/// Parses a line of printable ASCII (without its LF); the error is the break code.
pub(crate) fn parse_fields(text: &str) -> Result<Fields<'_>, &'static str> {
    let f: Vec<&str> = text.split(' ').collect();
    let version = f[0];
    if is_version_tag(version) && version != "PL1" {
        return Err("unsupported-version");
    }
    if f.len() != 9 || version != "PL1" {
        return Err("syntax");
    }
    let (Some(seq), Some(at), Some(kind)) = (number(f[1]), number(f[2]), Kind::parse(f[3])) else {
        return Err("syntax");
    };
    if !is_ledger_ulid(f[4]) || !is_author(f[7]) || !is_hex64(f[8]) {
        return Err("syntax");
    }
    let absent = f[5] == "-" && f[6] == "-";
    let present = is_rev_id(f[5]) && is_hex64(f[6]);
    let well_formed = if matches!(kind, Kind::Genesis | Kind::Purge) {
        absent
    } else {
        present
    };
    if !well_formed {
        return Err("syntax");
    }
    Ok(Fields {
        seq,
        at,
        kind,
        note: f[4],
        rev: opt(f[5]),
        sha: opt(f[6]),
        author: opt(f[7]),
        prev: f[8],
    })
}

// ---- writing ----

/// An event to record: everything of a line but `seq`, `author` and `prevHash`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub at_ms: u64,
    pub kind: Kind,
    pub note_id: String,
    pub rev_id: Option<String>,
    pub content_sha256: Option<String>,
    /// A `prune` or `purge` found by a catch-up: written with the author token `late`.
    pub late: bool,
}

impl Event {
    /// Line 0 of a new ledger.
    #[must_use]
    pub fn genesis(ledger_id: &str, at_ms: u64) -> Event {
        Event {
            at_ms,
            kind: Kind::Genesis,
            note_id: ledger_id.to_string(),
            rev_id: None,
            content_sha256: None,
            late: false,
        }
    }

    /// A content entry (`save`, `before-restore`, `restore`, `backfill`) for a revision's text.
    #[must_use]
    pub fn content(kind: Kind, note_id: &str, rev_id: &str, text: &[u8], at_ms: u64) -> Event {
        Event {
            at_ms,
            kind,
            note_id: note_id.to_string(),
            rev_id: Some(rev_id.to_string()),
            content_sha256: Some(content_hash(text)),
            late: false,
        }
    }

    /// A revision removed by retention; `content_sha256` is the hash of its text.
    #[must_use]
    pub fn prune(note_id: &str, rev_id: &str, content_sha256: &str, at_ms: u64) -> Event {
        Event {
            at_ms,
            kind: Kind::Prune,
            note_id: note_id.to_string(),
            rev_id: Some(rev_id.to_string()),
            content_sha256: Some(content_sha256.to_string()),
            late: false,
        }
    }

    /// A note purged with all its revisions.
    #[must_use]
    pub fn purge(note_id: &str, at_ms: u64) -> Event {
        Event {
            at_ms,
            kind: Kind::Purge,
            note_id: note_id.to_string(),
            rev_id: None,
            content_sha256: None,
            late: false,
        }
    }
}

/// Why an event cannot become a line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppendError {
    /// A field does not match its pattern (section 3.2), or `genesis` is not exactly line 0.
    Invalid,
    /// `seq` would pass 2^53 - 1.
    Full,
}

impl std::fmt::Display for AppendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            AppendError::Invalid => "the event does not fit the ledger line format",
            AppendError::Full => "the ledger is full",
        })
    }
}

/// Builds the next lines of a ledger. Every line it returns is well formed (it is parsed back).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Appender {
    next_seq: u64,
    prev_hash: String,
}

impl Appender {
    /// For a new ledger: the first event must be `genesis`.
    #[must_use]
    pub fn new_ledger() -> Appender {
        Appender {
            next_seq: 0,
            prev_hash: ZERO_HASH.to_string(),
        }
    }

    /// Continues the ledger whose last line is `head`.
    #[must_use]
    pub fn after(head: &Head) -> Appender {
        Appender {
            next_seq: head.seq + 1,
            prev_hash: head.entry_hash.clone(),
        }
    }

    /// The line (without LF) for `event`; the appender then points after it.
    ///
    /// # Errors
    /// `Invalid` when a field breaks its pattern, `Full` past 2^53 - 1 lines.
    pub fn line(&mut self, event: &Event) -> Result<String, AppendError> {
        if self.next_seq > MAX_NUMBER {
            return Err(AppendError::Full);
        }
        if (event.kind == Kind::Genesis) != (self.next_seq == 0) {
            return Err(AppendError::Invalid);
        }
        let line = format!(
            "PL1 {} {} {} {} {} {} {} {}",
            self.next_seq,
            event.at_ms,
            event.kind.as_str(),
            event.note_id,
            event.rev_id.as_deref().unwrap_or("-"),
            event.content_sha256.as_deref().unwrap_or("-"),
            if event.late { LATE_AUTHOR } else { "-" },
            self.prev_hash
        );
        match parse_fields(&line) {
            Ok(f) if f.seq == self.next_seq && f.kind == event.kind => {}
            _ => return Err(AppendError::Invalid),
        }
        self.prev_hash = entry_hash(line.as_bytes());
        self.next_seq += 1;
        Ok(line)
    }

    /// The head after the lines built so far, `None` before line 0.
    #[must_use]
    pub fn head(&self) -> Option<Head> {
        self.next_seq.checked_sub(1).map(|seq| Head {
            seq,
            entry_hash: self.prev_hash.clone(),
        })
    }
}

// ---- receipts (section 5.1) ----

/// UTC time of `ms` since the Unix epoch, as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
#[must_use]
pub fn iso_time(ms: u64) -> String {
    let days = ms / 86_400_000;
    let rest = ms % 86_400_000;
    // Civil date from days since 1970-01-01 (proleptic Gregorian).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

/// The receipt line of `head` (`at_ms` is the time of the head entry).
#[must_use]
pub fn receipt(ledger_id: &str, head: &Head, at_ms: u64) -> String {
    format!(
        "{RECEIPT_PREFIX} {ledger_id} {} {} {}",
        head.seq,
        head.entry_hash,
        iso_time(at_ms)
    )
}

/// `<seq> <entryHash>` and LF: the contents of a `.head` file (section 5.2).
#[must_use]
pub fn head_file(head: &Head) -> String {
    format!("{} {}\n", head.seq, head.entry_hash)
}

/// Reads a `.head` file into `(seq, entryHash)`; `None` when it is not exactly that form.
#[must_use]
pub fn parse_head_file(text: &str) -> Option<Head> {
    let (seq, hash) = text.strip_suffix('\n')?.split_once(' ')?;
    (is_hex64(hash))
        .then_some(())
        .and(number(seq))
        .map(|seq| Head {
            seq,
            entry_hash: hash.to_string(),
        })
}

// ---- backfill (section 4.5) ----

/// A revision present in the vault, as backfill needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRevision {
    pub note_id: String,
    pub rev_id: String,
    /// The revision's time (orders a note's revisions, oldest first).
    pub at: i64,
    pub content_sha256: String,
}

/// The events that bring a ledger (its verified `entries`, at least the genesis line) up to date
/// with the revisions present in the vault: per note in ascending note id order, first a `purge`
/// (no revision of the note is left) or one `prune` per recorded revision that is gone (in `seq`
/// order), then one `backfill` per present revision (oldest first, by time then revision id) that
/// has no standing content entry with the same text hash. For a new ledger this is one `backfill`
/// per revision.
#[must_use]
pub fn plan_backfill(entries: &[Entry], present: &[StoredRevision], at_ms: u64) -> Vec<Event> {
    // Per (note, revision): the newest content entry's hash and seq, while no prune or purge
    // removed it.
    let mut standing: BTreeMap<(String, String), (String, u64)> = BTreeMap::new();
    for e in entries {
        match (e.kind, &e.rev_id, &e.content_sha256) {
            (k, Some(rev), Some(sha)) if k.is_content() => {
                standing.insert((e.note_id.clone(), rev.clone()), (sha.clone(), e.seq));
            }
            (Kind::Prune, Some(rev), _) => {
                standing.remove(&(e.note_id.clone(), rev.clone()));
            }
            (Kind::Purge, _, _) => standing.retain(|(note, _), _| *note != e.note_id),
            _ => {}
        }
    }
    let mut by_note: BTreeMap<&str, Vec<&StoredRevision>> = BTreeMap::new();
    for r in present {
        by_note.entry(r.note_id.as_str()).or_default().push(r);
    }
    let notes: BTreeSet<&str> = standing
        .keys()
        .map(|(n, _)| n.as_str())
        .chain(by_note.keys().copied())
        .collect();

    let mut out = Vec::new();
    for note in notes {
        let mut revs = by_note.remove(note).unwrap_or_default();
        revs.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.rev_id.cmp(&b.rev_id)));
        let mut gone: Vec<(&str, &str, u64)> = standing
            .iter()
            .filter(|((n, rev), _)| n == note && !revs.iter().any(|r| r.rev_id == *rev))
            .map(|((_, rev), (sha, seq))| (rev.as_str(), sha.as_str(), *seq))
            .collect();
        gone.sort_by_key(|g| g.2);
        if revs.is_empty() {
            if !gone.is_empty() {
                out.push(Event {
                    late: true,
                    ..Event::purge(note, at_ms)
                });
            }
        } else {
            for (rev, sha, _) in gone {
                out.push(Event {
                    late: true,
                    ..Event::prune(note, rev, sha, at_ms)
                });
            }
        }
        for r in revs {
            let key = (note.to_string(), r.rev_id.clone());
            if standing
                .get(&key)
                .is_none_or(|(sha, _)| *sha != r.content_sha256)
            {
                out.push(Event {
                    at_ms,
                    kind: Kind::Backfill,
                    note_id: note.to_string(),
                    rev_id: Some(r.rev_id.clone()),
                    content_sha256: Some(r.content_sha256.clone()),
                    late: false,
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEDGER: &str = "01JFQ0A1B2C3D4E5F6G7H8J9KM";
    const NOTE: &str = "01JFQ1AAAAAAAAAAAAAAAAAAAA";

    #[test]
    fn appended_lines_verify() {
        let mut a = Appender::new_ledger();
        let mut bytes = Vec::new();
        for e in [
            Event::genesis(LEDGER, 1),
            Event::content(Kind::Save, NOTE, "1", b"one\n", 2),
            Event::content(Kind::Save, NOTE, "2", b"two\n", 3),
            Event::prune(NOTE, "1", &content_hash(b"one\n"), 3),
            Event::purge(NOTE, 4),
        ] {
            bytes.extend_from_slice(a.line(&e).unwrap().as_bytes());
            bytes.push(b'\n');
        }
        let r = verify_ledger(&bytes, LEDGER, &VerifyInput::default());
        assert!(r.ok);
        assert_eq!(r.head, a.head());
        assert_eq!(r.verified, 5);
    }

    #[test]
    fn appender_refuses_bad_fields() {
        let mut a = Appender::new_ledger();
        assert_eq!(
            a.line(&Event::content(Kind::Save, NOTE, "1", b"", 0)),
            Err(AppendError::Invalid)
        );
        assert!(a.line(&Event::genesis(LEDGER, 0)).is_ok());
        assert_eq!(
            a.line(&Event::content(Kind::Save, "lower", "1", b"", 0)),
            Err(AppendError::Invalid)
        );
        assert_eq!(
            a.line(&Event::content(Kind::Save, NOTE, "a b", b"", 0)),
            Err(AppendError::Invalid)
        );
        assert_eq!(
            a.line(&Event::genesis(LEDGER, 0)),
            Err(AppendError::Invalid)
        );
    }

    #[test]
    fn iso_times() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(1_767_225_780_000), "2026-01-01T00:03:00.000Z");
        assert_eq!(iso_time(951_782_400_123), "2000-02-29T00:00:00.123Z");
    }

    #[test]
    fn head_files_round_trip() {
        let head = Head {
            seq: 7,
            entry_hash: "a".repeat(64),
        };
        assert_eq!(parse_head_file(&head_file(&head)), Some(head));
        assert_eq!(parse_head_file("07 x\n"), None);
    }

    #[test]
    fn backfill_continues_a_ledger() {
        let mut a = Appender::new_ledger();
        let mut bytes = Vec::new();
        let b_note = "01JFQ1BBBBBBBBBBBBBBBBBBBB";
        for e in [
            Event::genesis(LEDGER, 1),
            Event::content(Kind::Save, NOTE, "1", b"one\n", 2),
            Event::content(Kind::Save, NOTE, "2", b"two\n", 3),
            Event::content(Kind::Save, b_note, "1", b"b\n", 4),
        ] {
            bytes.extend_from_slice(a.line(&e).unwrap().as_bytes());
            bytes.push(b'\n');
        }
        let (_, entries) = read_chain(&bytes, LEDGER);
        let rev = |note: &str, id: &str, at: i64, text: &[u8]| StoredRevision {
            note_id: note.to_string(),
            rev_id: id.to_string(),
            at,
            content_sha256: content_hash(text),
        };
        // Note A lost revision 1 and gained 3; note B is gone.
        let plan = plan_backfill(
            &entries,
            &[rev(NOTE, "3", 9, b"three\n"), rev(NOTE, "2", 3, b"two\n")],
            10,
        );
        let kinds: Vec<(Kind, &str, Option<&str>)> = plan
            .iter()
            .map(|e| (e.kind, e.note_id.as_str(), e.rev_id.as_deref()))
            .collect();
        assert_eq!(
            kinds,
            [
                (Kind::Prune, NOTE, Some("1")),
                (Kind::Backfill, NOTE, Some("3")),
                (Kind::Purge, b_note, None),
            ]
        );
        assert_eq!(
            plan[0].content_sha256.as_deref(),
            Some(content_hash(b"one\n").as_str())
        );
        // The removals a catch-up finds are written with the author token `late`; the backfill is not.
        assert_eq!(
            plan.iter().map(|e| e.late).collect::<Vec<_>>(),
            [true, false, true]
        );
        let last = entries.last().unwrap();
        let mut appender = Appender::after(&Head {
            seq: last.seq,
            entry_hash: last.entry_hash.clone(),
        });
        let authors: Vec<String> = plan
            .iter()
            .map(|e| {
                appender
                    .line(e)
                    .unwrap()
                    .split(' ')
                    .nth(7)
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(authors, ["late", "-", "late"]);
    }
}
