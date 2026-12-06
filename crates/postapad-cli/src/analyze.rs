//! Reads an exported vault (folder or `.zip`) into notes, attachments and label definitions, and
//! derives what `verify` and `stats` report from it (docs/FORMAT.md 4, 5, 6).

use std::collections::{BTreeMap, HashMap};

use postapad_core::content::display_title;
use postapad_core::format::{
    FileNameSource, FilenameStrategy, NoteKey, ParsedNote, ReadOnlyReason, WINDOWS_RESERVED_NAMES,
    collision_key, file_name_for, id8, parse_note, same_ulid, sanitize_title, serialize_note,
};
use postapad_core::format::{FrontmatterState, lines::is_whitespace};
use postapad_core::links::{
    BacklinkIndex, Embed, LinkScan, LinkSource, LinkState, NoteLink, find_links,
};
use postapad_core::vault::{
    LABELS_FILE_PATH, LabelsFileParse, LabelsFileStatus, parse_labels_file, resolve_labels,
};
use serde_json::{Value, json};

use crate::archive::Archive;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone)]
pub struct Problem {
    pub severity: Severity,
    pub code: &'static str,
    pub path: String,
    /// 1-based line in the file, when the problem has a place.
    pub line: Option<usize>,
    pub message: String,
}

impl Problem {
    fn new(severity: Severity, code: &'static str, path: &str, message: String) -> Self {
        Problem {
            severity,
            code,
            path: path.to_string(),
            line: None,
            message,
        }
    }

    #[must_use]
    pub fn to_json(&self) -> Value {
        let mut v = json!({
            "severity": if self.severity == Severity::Error { "error" } else { "warning" },
            "code": self.code,
            "path": self.path,
            "message": self.message,
        });
        if let Some(l) = self.line {
            v["line"] = json!(l);
        }
        v
    }
}

pub struct NoteInfo {
    pub path: String,
    /// Folder path of the note, `""` at the root.
    pub group: String,
    /// File name with extension.
    pub name: String,
    pub size: u64,
    /// `None` when the bytes are not valid UTF-8 (or could not be read).
    pub text: Option<String>,
    pub parsed: Option<ParsedNote>,
    pub title: String,
    /// Valid id, upper case.
    pub id: Option<String>,
    pub code: bool,
    /// Links and embeds of the body; empty for code notes (6) and unreadable notes.
    pub scan: LinkScan,
}

pub struct AttachmentInfo {
    pub path: String,
    /// Folder name under `attachments/`.
    pub dir: String,
    pub name: String,
    pub size: u64,
}

pub struct Vault {
    pub notes: Vec<NoteInfo>,
    pub attachments: Vec<AttachmentInfo>,
    /// Usable label names (NFC) from `.postapad/labels.json`.
    pub labels: Vec<String>,
    pub labels_present: bool,
    pub meta_size: u64,
    /// Problems found while reading (unreadable files, labels file, archive damage).
    pub read_problems: Vec<Problem>,
}

/// Resolution of one note link or embed that is not fine.
pub struct BrokenNoteLink {
    pub note: usize,
    pub link: NoteLink,
    pub state: LinkState,
}

pub struct BrokenEmbed {
    pub note: usize,
    pub embed: Embed,
    pub invalid_name: bool,
}

pub struct LinkReport {
    pub note_links: usize,
    pub url_links: usize,
    pub embeds: usize,
    pub broken_links: Vec<BrokenNoteLink>,
    pub broken_embeds: Vec<BrokenEmbed>,
}

fn is_note_path(name: &str) -> bool {
    name.len() > 3 && name[name.len() - 3..].eq_ignore_ascii_case(".md")
}

impl Vault {
    pub fn load(archive: &Archive) -> Vault {
        let mut v = Vault {
            notes: Vec::new(),
            attachments: Vec::new(),
            labels: Vec::new(),
            labels_present: false,
            meta_size: 0,
            read_problems: archive
                .problems
                .iter()
                .map(|m| Problem::new(Severity::Error, "archive", "", m.clone()))
                .collect(),
        };
        for f in &archive.files {
            let parts: Vec<&str> = f.path.split('/').collect();
            let (dirs, name) = parts.split_at(parts.len() - 1);
            let name = name[0];
            if dirs
                .iter()
                .any(|d| d.starts_with('.') && !d.eq_ignore_ascii_case(".postapad"))
            {
                continue;
            }
            if dirs
                .first()
                .is_some_and(|d| d.eq_ignore_ascii_case(".postapad"))
            {
                v.meta_size += f.size;
                if f.path.eq_ignore_ascii_case(LABELS_FILE_PATH) {
                    v.read_labels(archive, f);
                }
            } else if dirs
                .first()
                .is_some_and(|d| d.eq_ignore_ascii_case("attachments"))
            {
                if dirs.len() >= 2 {
                    if let Err(e) = archive.check(f) {
                        v.read_problems
                            .push(Problem::new(Severity::Error, "read", &f.path, e));
                    }
                    v.attachments.push(AttachmentInfo {
                        path: f.path.clone(),
                        dir: dirs[1].to_string(),
                        name: parts[2..].join("/"),
                        size: f.size,
                    });
                }
            } else if is_note_path(name) {
                v.read_note(archive, f, &dirs.join("/"), name);
            }
        }
        v
    }

    fn read_labels(&mut self, archive: &Archive, f: &crate::archive::FileInfo) {
        self.labels_present = true;
        let bytes = match archive.read(f) {
            Ok(b) => b,
            Err(e) => {
                self.read_problems
                    .push(Problem::new(Severity::Error, "read", &f.path, e));
                return;
            }
        };
        let Ok(text) = String::from_utf8(bytes) else {
            self.read_problems.push(Problem::new(
                Severity::Error,
                "labels-file",
                &f.path,
                "the label definitions file is not valid UTF-8".into(),
            ));
            return;
        };
        match parse_labels_file(&text) {
            LabelsFileParse::Ok {
                status, entries, ..
            } => {
                if status == LabelsFileStatus::UnsupportedVersion {
                    self.read_problems.push(Problem::new(
                        Severity::Warning,
                        "labels-file",
                        &f.path,
                        "the label definitions file has a newer version".into(),
                    ));
                }
                self.labels = resolve_labels(&entries)
                    .into_iter()
                    .map(|l| l.name)
                    .collect();
            }
            LabelsFileParse::Invalid { error, message } => {
                self.read_problems.push(Problem::new(
                    Severity::Error,
                    "labels-file",
                    &f.path,
                    format!(
                        "invalid label definitions file ({}): {message}",
                        error.code()
                    ),
                ));
            }
        }
    }

    fn read_note(
        &mut self,
        archive: &Archive,
        f: &crate::archive::FileInfo,
        group: &str,
        name: &str,
    ) {
        let mut note = NoteInfo {
            path: f.path.clone(),
            group: group.to_string(),
            name: name.to_string(),
            size: f.size,
            text: None,
            parsed: None,
            title: String::new(),
            id: None,
            code: false,
            scan: LinkScan::default(),
        };
        match archive.read(f) {
            Err(e) => self
                .read_problems
                .push(Problem::new(Severity::Error, "read", &f.path, e)),
            Ok(bytes) => match String::from_utf8(bytes) {
                Err(_) => self.read_problems.push(Problem::new(
                    Severity::Error,
                    "invalid-utf8",
                    &f.path,
                    "the file is not valid UTF-8".into(),
                )),
                Ok(text) => {
                    let parsed = parse_note(&text);
                    note.title = display_title(&parsed);
                    note.id = parsed.id.as_ref().map(|s| s.to_uppercase());
                    note.code = parsed.metadata.known.is_code_note();
                    if !note.code {
                        note.scan = find_links(&parsed.source.body);
                    }
                    note.parsed = Some(parsed);
                    note.text = Some(text);
                }
            },
        }
        self.notes.push(note);
    }

    /// The attachment an embed of `note` names, if there is one (6.5): exact name first, then
    /// the name that is equal after the collision rule.
    pub fn find_attachment(&self, note: &NoteInfo, name: &str) -> Option<&AttachmentInfo> {
        let id = note.id.as_deref()?;
        let own = || {
            self.attachments
                .iter()
                .filter(move |a| same_ulid(&a.dir, id))
        };
        own()
            .find(|a| a.name == name)
            .or_else(|| own().find(|a| collision_key(&a.name) == collision_key(name)))
    }

    pub fn link_report(&self) -> LinkReport {
        let mut ix = BacklinkIndex::new();
        let key = |n: &NoteInfo| n.id.clone().unwrap_or_else(|| n.path.clone());
        let mut by_key: HashMap<String, usize> = HashMap::new();
        for (i, n) in self.notes.iter().enumerate() {
            by_key.insert(key(n), i);
            ix.update(LinkSource {
                key: key(n),
                id: n.id.clone(),
                title: n.title.clone(),
                trashed: false,
                links: n.scan.notes.clone(),
                embeds: n.scan.note_embeds.clone(),
            });
        }
        let mut r = LinkReport {
            note_links: self.notes.iter().map(|n| n.scan.notes.len()).sum(),
            url_links: self.notes.iter().map(|n| n.scan.urls.len()).sum(),
            embeds: self.notes.iter().map(|n| n.scan.embeds.len()).sum(),
            broken_links: Vec::new(),
            broken_embeds: Vec::new(),
        };
        for b in ix.broken() {
            if let Some(&note) = by_key.get(&b.source) {
                r.broken_links.push(BrokenNoteLink {
                    note,
                    link: b.link,
                    state: b.state,
                });
            }
        }
        r.broken_links
            .sort_by(|a, b| (a.note, a.link.from).cmp(&(b.note, b.link.from)));
        for (i, n) in self.notes.iter().enumerate() {
            for e in &n.scan.embeds {
                let invalid_name = attachment_name_problem(&e.name).is_some();
                if invalid_name || self.find_attachment(n, &e.name).is_none() {
                    r.broken_embeds.push(BrokenEmbed {
                        note: i,
                        embed: e.clone(),
                        invalid_name,
                    });
                }
            }
        }
        r
    }

    /// Distinct group folders: every folder that holds a note, and its ancestors.
    pub fn groups(&self) -> Vec<String> {
        let mut set = std::collections::BTreeSet::new();
        for n in &self.notes {
            let mut path = String::new();
            for seg in n.group.split('/').filter(|s| !s.is_empty()) {
                if !path.is_empty() {
                    path.push('/');
                }
                path.push_str(seg);
                set.insert(path.clone());
            }
        }
        set.into_iter().collect()
    }

    /// Notes and attachments plus the vault's own files.
    pub fn total_bytes(&self) -> u64 {
        self.notes.iter().map(|n| n.size).sum::<u64>()
            + self.attachments.iter().map(|a| a.size).sum::<u64>()
            + self.meta_size
    }
}

/// Why `name` cannot be an attachment name (6.5), if it cannot.
pub fn attachment_name_problem(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("empty name");
    }
    if name.len() > 255 {
        return Some("longer than 255 bytes");
    }
    if name.chars().any(|c| {
        "<>:\"/\\|?*".contains(c) || (c.is_control() && !is_whitespace(c)) || c == '\u{7f}'
    }) {
        return Some("contains a character that is not allowed");
    }
    if name.chars().next().is_some_and(is_whitespace)
        || name.chars().next_back().is_some_and(is_whitespace)
    {
        return Some("starts or ends with whitespace");
    }
    if name.starts_with('.') || name.ends_with('.') {
        return Some("starts or ends with a dot");
    }
    let head = name.split('.').next().unwrap_or("").to_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&head.as_str()) {
        return Some("is a Windows device name");
    }
    None
}

/// 1-based line of byte `offset` in `text` (LF, CRLF and lone CR end a line).
pub fn line_of(text: &str, offset: usize) -> usize {
    let b = text.as_bytes();
    let end = offset.min(b.len());
    let mut line = 1;
    let mut i = 0;
    while i < end {
        match b[i] {
            b'\n' => line += 1,
            b'\r' => {
                if b.get(i + 1) != Some(&b'\n') {
                    line += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    line
}

fn strip_collision_suffix(stem: &str) -> &str {
    if let Some(open) = stem.rfind(" (")
        && let Some(num) = stem[open + 2..].strip_suffix(')')
        && !num.is_empty()
        && num.bytes().all(|c| c.is_ascii_digit())
    {
        return &stem[..open];
    }
    stem
}

/// Judges a note's file name: `Err` when it breaks the naming rules (5.3), `Ok(false)` when it is
/// valid but none of the four strategies would give it, `Ok(true)` when a strategy does.
fn judge_filename(note: &NoteInfo) -> Result<bool, String> {
    let stem = &note.name[..note.name.len() - 3];
    let core = strip_collision_suffix(stem);
    if let (Some(id), Some(parsed)) = (&note.id, &note.parsed) {
        let created = parsed.metadata.known.created.as_deref();
        let src = FileNameSource {
            title: &note.title,
            id,
            created,
            modified_date: None,
        };
        let matches = [
            FilenameStrategy::Title,
            FilenameStrategy::TitleId,
            FilenameStrategy::DateTitle,
            FilenameStrategy::Id,
        ]
        .iter()
        .any(|&s| {
            let want = file_name_for(&src, s);
            let want = &want[..want.len() - 3];
            want == core || want == stem
        });
        if matches {
            return Ok(true);
        }
    }
    let mut inner = core;
    let b = inner.as_bytes();
    if b.len() > 11
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && b[10] == b' '
    {
        inner = &inner[11..];
    }
    if let Some(id) = &note.id {
        let tail = format!("--{}", id8(id));
        if inner.len() > tail.len() && inner[inner.len() - tail.len()..].eq_ignore_ascii_case(&tail)
        {
            inner = &inner[..inner.len() - tail.len()];
        }
    }
    if sanitize_title(inner) == inner {
        // Without an id there is nothing a strategy could derive the name from.
        Ok(note.id.is_none())
    } else {
        Err(format!(
            "the file name is not a valid name by the naming rules (it should read `{}`)",
            sanitize_title(inner)
        ))
    }
}

/// Everything `verify` checks.
pub fn verify_problems(v: &Vault) -> Vec<Problem> {
    let mut out: Vec<Problem> = v.read_problems.clone();
    if v.notes.is_empty() {
        out.push(Problem::new(
            Severity::Error,
            "no-notes",
            "",
            "no notes found (this is not an export folder or archive of notes)".into(),
        ));
    }
    let mut ids: BTreeMap<String, Vec<&str>> = BTreeMap::new();
    let mut names: HashMap<(String, String), &str> = HashMap::new();
    for n in &v.notes {
        if let (Some(text), Some(parsed)) = (&n.text, &n.parsed) {
            if serialize_note(&parsed.source) != *text {
                out.push(Problem::new(
                    Severity::Error,
                    "roundtrip",
                    &n.path,
                    "parse then serialize does not give the same bytes".into(),
                ));
            }
            if parsed.metadata.state == FrontmatterState::Invalid {
                out.push(Problem::new(
                    Severity::Warning,
                    "frontmatter-invalid",
                    &n.path,
                    "the frontmatter is not valid YAML for Postapad; it is kept as text".into(),
                ));
            }
            if parsed.read_only == Some(ReadOnlyReason::UnsupportedVersion) {
                out.push(Problem::new(
                    Severity::Warning,
                    "unsupported-version",
                    &n.path,
                    "the note has a newer format version and is read-only".into(),
                ));
            }
            if let Some(id) = &n.id {
                ids.entry(id.clone()).or_default().push(&n.path);
            } else if parsed.metadata.invalid_keys.contains(&NoteKey::Id) {
                out.push(Problem::new(
                    Severity::Error,
                    "id-invalid",
                    &n.path,
                    "the frontmatter id is not a valid ULID".into(),
                ));
            } else {
                out.push(Problem::new(
                    Severity::Error,
                    "id-missing",
                    &n.path,
                    "the note has no frontmatter id".into(),
                ));
            }
            match judge_filename(n) {
                Err(m) => out.push(Problem::new(
                    Severity::Error,
                    "filename-invalid",
                    &n.path,
                    m,
                )),
                Ok(false) => out.push(Problem::new(
                    Severity::Warning,
                    "filename-mismatch",
                    &n.path,
                    "the file name is valid but is not what any file naming setting would give"
                        .into(),
                )),
                Ok(true) => {}
            }
        }
        let key = (n.group.clone(), collision_key(&n.name));
        if let Some(first) = names.get(&key) {
            out.push(Problem::new(
                Severity::Error,
                "filename-collision",
                &n.path,
                format!("the file name equals the name of {first} once case and Unicode form are ignored"),
            ));
        } else {
            names.insert(key, &n.path);
        }
    }
    for (id, paths) in &ids {
        if paths.len() > 1 {
            for p in paths {
                out.push(Problem::new(
                    Severity::Error,
                    "id-duplicate",
                    p,
                    format!(
                        "the id {id} is also used by {} other note(s)",
                        paths.len() - 1
                    ),
                ));
            }
        }
    }
    let links = v.link_report();
    for b in &links.broken_links {
        let n = &v.notes[b.note];
        let mut p = Problem::new(
            Severity::Error,
            "link-broken",
            &n.path,
            format!(
                "note link to {} does not resolve ({})",
                match &b.link.target {
                    postapad_core::links::NoteLinkTarget::Id(s)
                    | postapad_core::links::NoteLinkTarget::Title(s) => s.as_str(),
                },
                b.state.as_str()
            ),
        );
        if let (Some(text), Some(parsed)) = (&n.text, &n.parsed) {
            p.line = Some(line_of(
                text,
                text.len() - parsed.source.body.len() + b.link.from,
            ));
        }
        out.push(p);
    }
    for b in &links.broken_embeds {
        let n = &v.notes[b.note];
        let mut p = Problem::new(
            Severity::Error,
            if b.invalid_name {
                "embed-invalid"
            } else {
                "embed-missing"
            },
            &n.path,
            if b.invalid_name {
                format!("embed `{}` is not a valid attachment name", b.embed.name)
            } else {
                format!("embed `{}` has no attachment", b.embed.name)
            },
        );
        if let (Some(text), Some(parsed)) = (&n.text, &n.parsed) {
            p.line = Some(line_of(
                text,
                text.len() - parsed.source.body.len() + b.embed.from,
            ));
        }
        out.push(p);
    }
    for a in &v.attachments {
        if let Some(why) = attachment_name_problem(&a.name) {
            out.push(Problem::new(
                Severity::Error,
                "attachment-name-invalid",
                &a.path,
                format!("the attachment name is not valid: {why}"),
            ));
        }
        if !v
            .notes
            .iter()
            .any(|n| n.id.as_deref().is_some_and(|id| same_ulid(id, &a.dir)))
        {
            out.push(Problem::new(
                Severity::Warning,
                "attachment-orphan",
                &a.path,
                "no exported note has this id".into(),
            ));
        }
    }
    out
}
