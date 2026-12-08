//! Verification (docs/LEDGER.md section 6): one ledger, or every ledger of a vault together.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::{Map, Value, json};

use super::{
    Entry, Head, Kind, LATE_AUTHOR, RECEIPT_PREFIX, ZERO_HASH, content_hash, entry_hash,
    is_ledger_ulid, parse_fields,
};

/// A revision present in the vault. Other revision fields are never read (section 4.4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionInput {
    pub note_id: String,
    pub rev_id: String,
    /// The revision's text, byte-exact.
    pub text: Vec<u8>,
}

/// A note's current text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteInput {
    pub note_id: String,
    pub text: Vec<u8>,
}

/// Optional inputs of a verification (section 6).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifyInput {
    pub revisions: Option<Vec<RevisionInput>>,
    pub notes: Option<Vec<NoteInput>>,
    /// Receipt lines (section 5.1), in order.
    pub anchors: Vec<String>,
    /// Limits the revision and note checks to these notes.
    pub note_ids: Option<Vec<String>>,
    /// `verify_vault` only: ids of the ledgers whose head file exists but cannot be read or is not
    /// `<seq> <entryHash>` and LF (section 5.2). Each is a problem (`head-unreadable`).
    pub unreadable_heads: Vec<String>,
}

impl VerifyInput {
    fn in_scope(&self, note_id: &str) -> bool {
        self.note_ids
            .as_ref()
            .is_none_or(|ids| ids.iter().any(|i| i == note_id))
    }
}

/// One problem or info item; the members present depend on the code (section 6.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub code: &'static str,
    pub note_id: Option<String>,
    pub rev_id: Option<String>,
    pub ledger_id: Option<String>,
    pub seq: Option<u64>,
    pub anchor: Option<usize>,
}

impl Item {
    fn code(code: &'static str) -> Item {
        Item {
            code,
            note_id: None,
            rev_id: None,
            ledger_id: None,
            seq: None,
            anchor: None,
        }
    }

    fn note(code: &'static str, note_id: &str) -> Item {
        Item {
            note_id: Some(note_id.to_string()),
            ..Item::code(code)
        }
    }

    fn revision(code: &'static str, note_id: &str, rev_id: &str) -> Item {
        Item {
            rev_id: Some(rev_id.to_string()),
            ..Item::note(code, note_id)
        }
    }

    fn anchor(code: &'static str, anchor: usize, seq: Option<u64>) -> Item {
        Item {
            anchor: Some(anchor),
            seq,
            ..Item::code(code)
        }
    }

    #[must_use]
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("code".into(), json!(self.code));
        if let Some(v) = &self.note_id {
            m.insert("noteId".into(), json!(v));
        }
        if let Some(v) = &self.rev_id {
            m.insert("revId".into(), json!(v));
        }
        if let Some(v) = &self.ledger_id {
            m.insert("ledgerId".into(), json!(v));
        }
        if let Some(v) = self.anchor {
            m.insert("anchor".into(), json!(v));
        }
        if let Some(v) = self.seq {
            m.insert("seq".into(), json!(v));
        }
        Value::Object(m)
    }
}

fn by_note_and_rev(a: &Item, b: &Item) -> std::cmp::Ordering {
    a.note_id
        .cmp(&b.note_id)
        .then_with(|| a.rev_id.cmp(&b.rev_id))
}

/// State of the chain check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chain {
    Intact,
    Broken,
    Unsupported,
}

impl Chain {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Chain::Intact => "intact",
            Chain::Broken => "broken",
            Chain::Unsupported => "unsupported",
        }
    }
}

/// The first broken line (section 6.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrokenAt {
    pub line: usize,
    pub code: &'static str,
}

/// The report of one ledger (section 6.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub ok: bool,
    pub ledger_id: Option<String>,
    pub lines: usize,
    pub verified: usize,
    pub chain: Chain,
    pub head: Option<Head>,
    pub broken_at: Option<BrokenAt>,
    pub problems: Vec<Item>,
    pub info: Vec<Item>,
}

fn items(list: &[Item]) -> Value {
    Value::Array(list.iter().map(Item::to_json).collect())
}

impl Report {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.ok,
            "ledgerId": self.ledger_id,
            "lines": self.lines,
            "verified": self.verified,
            "chain": self.chain.as_str(),
            "head": self.head.as_ref().map(|h| json!({"seq": h.seq, "entryHash": h.entry_hash})),
            "brokenAt": self.broken_at.map(|b| json!({"line": b.line, "code": b.code})),
            "problems": items(&self.problems),
            "info": items(&self.info),
        })
    }
}

/// Splits at LF and runs the chain check (6.1); returns the report skeleton and the verified prefix.
fn walk(bytes: &[u8], ledger_id: &str) -> (Report, Vec<Entry>) {
    let mut parts: Vec<&[u8]> = bytes.split(|b| *b == b'\n').collect();
    let incomplete_tail = bytes.last().is_some_and(|b| *b != b'\n');
    if !incomplete_tail {
        // The empty piece after the last LF (or of an empty file) is not a line.
        parts.pop();
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut found_id = None;
    let mut broken = bytes.is_empty().then_some(BrokenAt {
        line: 0,
        code: "empty",
    });
    for (i, part) in parts.iter().enumerate() {
        if broken.is_some() {
            break;
        }
        let fail = |code| Some(BrokenAt { line: i, code });
        if incomplete_tail && i == parts.len() - 1 {
            broken = fail("incomplete-line");
            break;
        }
        if part.iter().any(|b| !(0x20..=0x7e).contains(b)) {
            broken = fail("bad-bytes");
            break;
        }
        // Printable ASCII is valid UTF-8.
        let text = std::str::from_utf8(part).unwrap_or_default();
        let f = match parse_fields(text) {
            Ok(f) => f,
            Err(code) => {
                broken = fail(code);
                break;
            }
        };
        if i == 0 && f.kind == Kind::Genesis {
            found_id = Some(f.note.to_string());
        }
        let expected_prev = entries.last().map_or(ZERO_HASH, |e| e.entry_hash.as_str());
        if f.seq != i as u64 {
            broken = fail("seq");
        } else if (f.kind == Kind::Genesis) != (i == 0) {
            broken = fail("genesis");
        } else if f.prev != expected_prev {
            broken = fail("prev-hash");
        } else if i == 0 && f.note != ledger_id {
            broken = fail("ledger-id");
        } else {
            entries.push(Entry {
                seq: f.seq,
                at_ms: f.at,
                kind: f.kind,
                note_id: f.note.to_string(),
                rev_id: f.rev.map(str::to_string),
                content_sha256: f.sha.map(str::to_string),
                author: f.author.map(str::to_string),
                entry_hash: entry_hash(part),
            });
        }
    }
    let chain = match broken {
        None => Chain::Intact,
        Some(b) if b.code == "unsupported-version" => Chain::Unsupported,
        Some(_) => Chain::Broken,
    };
    let report = Report {
        ok: false,
        ledger_id: found_id,
        lines: parts.len(),
        verified: entries.len(),
        chain,
        head: entries.last().map(|e| Head {
            seq: e.seq,
            entry_hash: e.entry_hash.clone(),
        }),
        broken_at: broken,
        problems: Vec::new(),
        info: Vec::new(),
    };
    (report, entries)
}

/// Entry checks (6.2): `prune` lines that disagree with the newest content entry of their
/// revision, and content entries that replace a standing entry of the same revision with a
/// different hash (`revision-rewritten`), in `seq` order; and the information item for every
/// `prune` or `purge` a catch-up wrote (author token `late`).
fn entry_checks(entries: &[Entry]) -> (Vec<Item>, Vec<Item>) {
    let mut recorded: HashMap<(&str, &str), &str> = HashMap::new();
    let mut standing: HashMap<(&str, &str), &str> = HashMap::new();
    let mut problems = Vec::new();
    let mut info = Vec::new();
    for e in entries {
        if e.kind.is_removal() && e.author.as_deref() == Some(LATE_AUTHOR) {
            let mut item = Item::note("disappeared-while-not-recording", &e.note_id);
            item.seq = Some(e.seq);
            info.push(item);
        }
        let (Some(rev), sha) = (e.rev_id.as_deref(), e.content_sha256.as_deref()) else {
            if e.kind == Kind::Purge {
                recorded.retain(|(note, _), _| *note != e.note_id);
                standing.retain(|(note, _), _| *note != e.note_id);
            }
            continue;
        };
        let key = (e.note_id.as_str(), rev);
        let sha = sha.unwrap_or_default();
        if e.kind.is_content() {
            if standing.get(&key).is_some_and(|was| *was != sha) {
                let mut item = Item::revision("revision-rewritten", &e.note_id, rev);
                item.seq = Some(e.seq);
                problems.push(item);
            }
            recorded.insert(key, sha);
            standing.insert(key, sha);
        } else if e.kind == Kind::Prune {
            if recorded.get(&key).is_some_and(|known| *known != sha) {
                let mut item = Item::revision("prune-mismatch", &e.note_id, rev);
                item.seq = Some(e.seq);
                problems.push(item);
            }
            standing.remove(&key);
        }
    }
    (problems, info)
}

/// A parsed receipt: ledger id, seq, entry hash.
fn parse_receipt(a: &str) -> Option<(&str, u64, &str)> {
    let f: Vec<&str> = a.split(' ').collect();
    if f.len() != 5 || f[0] != RECEIPT_PREFIX || !is_ledger_ulid(f[1]) || !is_iso(f[4]) {
        return None;
    }
    let seq = f[2].as_bytes();
    let canonical = !seq.is_empty()
        && seq.len() <= 16
        && seq.iter().all(u8::is_ascii_digit)
        && (seq[0] != b'0' || seq.len() == 1);
    let hash_ok = f[3].len() == 64 && f[3].bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
    if !canonical || !hash_ok {
        return None;
    }
    Some((f[1], f[2].parse().ok()?, f[3]))
}

/// `YYYY-MM-DDTHH:MM:SS` with optional `.mmm`, then `Z`.
fn is_iso(s: &str) -> bool {
    let b = s.as_bytes();
    let shape: &[u8] = match b.len() {
        20 => b"dddd-dd-ddTdd:dd:ddZ",
        24 => b"dddd-dd-ddTdd:dd:dd.dddZ",
        _ => return false,
    };
    b.iter().zip(shape).all(|(c, p)| {
        if *p == b'd' {
            c.is_ascii_digit()
        } else {
            c == p
        }
    })
}

fn anchor_items(report: &mut Report, entries: &[Entry], ledger_id: &str, anchors: &[String]) {
    for (i, a) in anchors.iter().enumerate() {
        match parse_receipt(a) {
            None => report.info.push(Item::anchor("anchor-unreadable", i, None)),
            Some((id, _, _)) if id != ledger_id => {
                report
                    .info
                    .push(Item::anchor("anchor-other-ledger", i, None));
            }
            Some((_, seq, hash)) => match usize::try_from(seq).ok().and_then(|s| entries.get(s)) {
                None => report
                    .problems
                    .push(Item::anchor("anchor-not-reached", i, Some(seq))),
                Some(e) if e.entry_hash != hash => {
                    report
                        .problems
                        .push(Item::anchor("anchor-mismatch", i, Some(seq)));
                }
                Some(_) => {}
            },
        }
    }
}

/// Per revision of one ledger: the newest content entry (hash and seq; `None` hash when the only
/// entry is a `prune`) and whether a later `prune` or `purge` removed it (6.3).
struct RevState {
    sha: Option<String>,
    seq: u64,
    removed: bool,
}

fn revision_states(entries: &[Entry]) -> BTreeMap<(String, String), RevState> {
    let mut state: BTreeMap<(String, String), RevState> = BTreeMap::new();
    for e in entries {
        match (e.kind, &e.rev_id) {
            (k, Some(rev)) if k.is_content() => {
                state.insert(
                    (e.note_id.clone(), rev.clone()),
                    RevState {
                        sha: e.content_sha256.clone(),
                        seq: e.seq,
                        removed: false,
                    },
                );
            }
            (Kind::Prune, Some(rev)) => {
                state
                    .entry((e.note_id.clone(), rev.clone()))
                    .and_modify(|s| s.removed = true)
                    .or_insert(RevState {
                        sha: None,
                        seq: e.seq,
                        removed: true,
                    });
            }
            (Kind::Purge, _) => {
                for ((note, _), s) in &mut state {
                    if *note == e.note_id {
                        s.removed = true;
                    }
                }
            }
            _ => {}
        }
    }
    state
}

/// Per note of one ledger: the hash of the newest content entry still standing.
fn standing_texts(entries: &[Entry]) -> HashMap<&str, (&str, &str)> {
    let mut last: HashMap<&str, (&str, &str)> = HashMap::new();
    for e in entries {
        let rev = e.rev_id.as_deref().unwrap_or_default();
        if e.kind.is_content() {
            last.insert(
                &e.note_id,
                (rev, e.content_sha256.as_deref().unwrap_or_default()),
            );
        } else if e.kind == Kind::Purge
            || (e.kind == Kind::Prune && last.get(e.note_id.as_str()).is_some_and(|l| l.0 == rev))
        {
            last.remove(e.note_id.as_str());
        }
    }
    last
}

/// One ledger as `verifyVault` sees it: its id and its verified prefix.
struct Intact<'a> {
    ledger_id: &'a str,
    entries: Vec<Entry>,
}

/// One intact ledger's id and its per-revision state.
type LedgerStates<'a> = (&'a str, BTreeMap<(String, String), RevState>);
type States<'a> = [LedgerStates<'a>];

/// The ledgers (in order) whose newest content entry for `key` exists.
fn recorded_by<'s>(states: &'s States<'_>, key: &(String, String)) -> Vec<(&'s str, &'s RevState)> {
    states
        .iter()
        .filter_map(|(id, st)| st.get(key).filter(|s| s.sha.is_some()).map(|s| (*id, s)))
        .collect()
}

/// The revision and note checks over the union of intact ledgers (6.3, 6.6). With one ledger the
/// items name no ledger id.
fn revision_checks(
    intact: &[Intact<'_>],
    input: &VerifyInput,
    name_ledger: bool,
    problems: &mut Vec<Item>,
    info: &mut Vec<Item>,
) {
    if let Some(revisions) = &input.revisions {
        let states: Vec<LedgerStates<'_>> = intact
            .iter()
            .map(|l| (l.ledger_id, revision_states(&l.entries)))
            .collect();
        let recorded_by = |key: &(String, String)| recorded_by(&states, key);
        let removed = |key: &(String, String)| {
            states
                .iter()
                .any(|(_, st)| st.get(key).is_some_and(|s| s.removed))
        };
        let with_entry = |code, note: &str, rev: &str, ledger: &str, seq| {
            let mut item = Item::revision(code, note, rev);
            item.seq = Some(seq);
            if name_ledger {
                item.ledger_id = Some(ledger.to_string());
            }
            item
        };
        let mut found = Vec::new();
        let mut after = Vec::new();
        let mut present = BTreeSet::new();
        for r in revisions.iter().filter(|r| input.in_scope(&r.note_id)) {
            let key = (r.note_id.clone(), r.rev_id.clone());
            let by = recorded_by(&key);
            if let Some((first_id, first)) = by.first() {
                let sha = content_hash(&r.text);
                if !by
                    .iter()
                    .any(|(_, s)| s.sha.as_deref() == Some(sha.as_str()))
                {
                    found.push(with_entry(
                        "content-mismatch",
                        &r.note_id,
                        &r.rev_id,
                        first_id,
                        first.seq,
                    ));
                } else if removed(&key) {
                    after.push(Item::revision(
                        "revision-present-after-removal",
                        &r.note_id,
                        &r.rev_id,
                    ));
                }
            } else {
                found.push(Item::revision(
                    "revision-not-recorded",
                    &r.note_id,
                    &r.rev_id,
                ));
            }
            present.insert(key);
        }
        let keys: BTreeSet<&(String, String)> =
            states.iter().flat_map(|(_, st)| st.keys()).collect();
        for key in keys {
            if !input.in_scope(&key.0) || removed(key) || present.contains(key) {
                continue;
            }
            if let Some((first_id, first)) = recorded_by(key).first() {
                found.push(with_entry(
                    "revision-missing",
                    &key.0,
                    &key.1,
                    first_id,
                    first.seq,
                ));
            }
        }
        found.sort_by(by_note_and_rev);
        after.sort_by(by_note_and_rev);
        problems.extend(found);
        info.extend(after);
    }
    if let Some(notes) = &input.notes {
        let lasts: Vec<HashMap<&str, (&str, &str)>> =
            intact.iter().map(|l| standing_texts(&l.entries)).collect();
        let mut edited: Vec<&str> = notes
            .iter()
            .filter(|n| input.in_scope(&n.note_id))
            .filter(|n| {
                let standing: Vec<&str> = lasts
                    .iter()
                    .filter_map(|l| l.get(n.note_id.as_str()).map(|s| s.1))
                    .collect();
                !standing.is_empty() && !standing.contains(&content_hash(&n.text).as_str())
            })
            .map(|n| n.note_id.as_str())
            .collect();
        edited.sort_unstable();
        for note in edited {
            info.push(Item::note("unsnapshotted-edits", note));
        }
    }
}

/// The chain check alone: the report (without revision, note and anchor items) and the verified
/// prefix. Writers use it to find the head they continue from.
#[must_use]
pub fn read_chain(bytes: &[u8], ledger_id: &str) -> (Report, Vec<Entry>) {
    let (mut report, entries) = walk(bytes, ledger_id);
    (report.problems, report.info) = entry_checks(&entries);
    report.ok = report.chain == Chain::Intact && report.problems.is_empty();
    (report, entries)
}

/// Verifies one ledger (sections 6.1 to 6.5). `ledger_id` is the id the caller expects.
#[must_use]
pub fn verify_ledger(bytes: &[u8], ledger_id: &str, input: &VerifyInput) -> Report {
    let (mut report, entries) = read_chain(bytes, ledger_id);
    let intact = report.chain == Chain::Intact;
    if !intact && (input.revisions.is_some() || input.notes.is_some()) {
        report.info.insert(0, Item::code("revisions-not-checked"));
    }
    let entries = if intact {
        let one = [Intact { ledger_id, entries }];
        revision_checks(&one, input, false, &mut report.problems, &mut report.info);
        let [Intact { entries, .. }] = one;
        entries
    } else {
        entries
    };
    anchor_items(&mut report, &entries, ledger_id, &input.anchors);
    report.ok = intact && report.problems.is_empty();
    report
}

/// One ledger file of a vault; `ledger_id` comes from its file name `<ledgerId>.ledger`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerFile {
    pub ledger_id: String,
    pub bytes: Vec<u8>,
}

/// One ledger's report inside a vault report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultLedger {
    pub ledger_id: String,
    pub report: Report,
}

/// The report of every ledger of a vault (section 6.6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultReport {
    pub ok: bool,
    pub ledgers: Vec<VaultLedger>,
    pub broken: Vec<String>,
    pub problems: Vec<Item>,
    pub info: Vec<Item>,
}

impl VaultReport {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.ok,
            "ledgers": self.ledgers.iter()
                .map(|l| json!({"ledgerId": l.ledger_id, "report": l.report.to_json()}))
                .collect::<Vec<_>>(),
            "broken": self.broken,
            "problems": items(&self.problems),
            "info": items(&self.info),
        })
    }
}

/// Verifies every ledger of a vault and checks the revisions and notes against the union of the
/// intact ones (section 6.6).
#[must_use]
pub fn verify_vault(ledgers: &[LedgerFile], input: &VerifyInput) -> VaultReport {
    let receipts: Vec<Option<(&str, u64, &str)>> = input
        .anchors
        .iter()
        .map(String::as_str)
        .map(parse_receipt)
        .collect();
    let mut sorted: Vec<&LedgerFile> = ledgers.iter().collect();
    sorted.sort_by(|a, b| a.ledger_id.cmp(&b.ledger_id));

    let mut out = Vec::new();
    let mut intact = Vec::new();
    for l in sorted {
        let mine: Vec<usize> = receipts
            .iter()
            .enumerate()
            .filter(|(_, m)| m.is_some_and(|m| m.0 == l.ledger_id))
            .map(|(i, _)| i)
            .collect();
        let (mut report, entries) = read_chain(&l.bytes, &l.ledger_id);
        let routed: Vec<String> = mine.iter().map(|i| input.anchors[*i].clone()).collect();
        anchor_items(&mut report, &entries, &l.ledger_id, &routed);
        for item in report.problems.iter_mut().chain(report.info.iter_mut()) {
            if let Some(a) = item.anchor {
                item.anchor = Some(mine[a]);
            }
        }
        report.ok = report.chain == Chain::Intact && report.problems.is_empty();
        if report.chain == Chain::Intact {
            intact.push(Intact {
                ledger_id: &l.ledger_id,
                entries,
            });
        }
        out.push(VaultLedger {
            ledger_id: l.ledger_id.clone(),
            report,
        });
    }

    let mut problems = Vec::new();
    let mut info = Vec::new();
    if intact.is_empty() {
        if input.revisions.is_some() || input.notes.is_some() {
            info.push(Item::code("revisions-not-checked"));
        }
    } else {
        revision_checks(&intact, input, true, &mut problems, &mut info);
    }
    for (i, m) in receipts.iter().enumerate() {
        match m {
            None => info.push(Item::anchor("anchor-unreadable", i, None)),
            // A receipt or head file naming a ledger the vault does not have: the ledger was
            // removed (or never synced here).
            Some((id, _, _)) if !ledgers.iter().any(|l| l.ledger_id == *id) => {
                problems.push(Item::anchor("anchor-ledger-missing", i, None));
            }
            Some(_) => {}
        }
    }
    let mut unreadable: Vec<&String> = input.unreadable_heads.iter().collect();
    unreadable.sort();
    for id in unreadable {
        let mut item = Item::code("head-unreadable");
        item.ledger_id = Some(id.clone());
        problems.push(item);
    }
    VaultReport {
        ok: out.iter().all(|l| l.report.ok) && problems.is_empty(),
        broken: out
            .iter()
            .filter(|l| l.report.chain != Chain::Intact)
            .map(|l| l.ledger_id.clone())
            .collect(),
        ledgers: out,
        problems,
        info,
    }
}
