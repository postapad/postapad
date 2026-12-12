//! Golden format corpus runner (`fixtures/format/manifest.json`, contract in `fixtures/README.md`).
//!
//! A custom harness (no libtest) so that every case is reported under its full case id
//! (`<section>/<id>`) the way the TS suite names its tests. Every section of the manifest runs;
//! the process exits non-zero when any case fails. Comparisons are byte-exact.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use postapad_core::content::{
    DateKind, derive_title, find_checkboxes, find_dated_lines, find_label_matches, find_labels,
    markdown_body, note_label_set, note_local_labels, rename_note_label, resolve_note_label,
    set_line_date, toggle_note_checkbox, unresolve_note_label,
};
use postapad_core::format::yaml::format_yaml_string;
use postapad_core::format::{
    EditError, EditOptions, FileNameSource, FilenameStrategy, MetaValue, NoteKey, Patch,
    adopt_note, create_note_text, file_name_for, parse_note, remove_metadata_key,
    resolve_collision, sanitize_title, serialize_note, set_metadata_value, update_metadata,
};
use postapad_core::links::{
    BacklinkIndex, FlattenNote, FlattenVault, FormatNoteLinkOptions, LinkSource, NoteLinkTarget,
    find_embeds, find_links, flatten_body, format_embed, format_note_link, is_openable_url,
};
use postapad_core::vault::{
    LabelsFileLabel, LabelsFileParse, LabelsFileStatus, parse_labels_file, resolve_labels,
    write_labels_file,
};
use postapad_core::{content::display_title, utf16_len};
use serde_json::Value;

type Check = Result<(), String>;

struct Runner {
    base: PathBuf,
    results: Vec<(String, String, Check)>,
}

impl Runner {
    fn case(&mut self, section: &str, name: String, f: impl FnOnce(&Self) -> Check) {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(self)))
            .unwrap_or_else(|_| Err("panic".to_string()));
        println!(
            "test {name} ... {}",
            if r.is_ok() { "ok" } else { "FAILED" }
        );
        self.results.push((section.to_string(), name, r));
    }

    fn read_json(&self, rel: &str) -> Value {
        let bytes = fs::read(self.base.join(rel)).expect("read json");
        serde_json::from_slice(&bytes).expect("parse json")
    }

    /// Decoded text of a corpus file; a BOM is kept (Rust's UTF-8 decoding keeps it).
    fn load(&self, rel: &str) -> String {
        let bytes = fs::read(self.base.join(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}"));
        String::from_utf8(bytes).unwrap_or_else(|e| panic!("{rel} is not UTF-8: {e}"))
    }
}

#[allow(clippy::needless_pass_by_value)] // call sites pass fresh values; references would only add noise
fn eq<T: PartialEq + std::fmt::Debug>(what: &str, got: T, want: T) -> Check {
    if got == want {
        Ok(())
    } else {
        Err(format!("{what}: got {got:?}, want {want:?}"))
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("missing string field {key}"))
}

fn meta_value(v: &Value) -> Option<MetaValue> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(MetaValue::Str(s.clone())),
        Value::Bool(b) => Some(MetaValue::Bool(*b)),
        Value::Number(n) => Some(MetaValue::Int(n.as_i64().unwrap_or(i64::MIN))),
        Value::Array(a) => Some(MetaValue::List(
            a.iter()
                .map(|x| x.as_str().unwrap_or("").to_string())
                .collect(),
        )),
        Value::Object(_) => panic!("unexpected object value"),
    }
}

fn patch_of(obj: &serde_json::Map<String, Value>) -> Patch {
    let mut p = Patch::new();
    for (k, v) in obj {
        let key = NoteKey::from_name(k).unwrap_or_else(|| panic!("unknown key {k}"));
        p.put(key, meta_value(v));
    }
    p
}

fn check_parse(r: &Runner, rel: &str, fx: &Value, label_set: &[String]) -> Check {
    let text = r.load(rel);
    let note = parse_note(&text);
    let out = serialize_note(&note.source);
    if out != text {
        return Err("serialize(parse(f)) != f".into());
    }
    let fm = note.source.frontmatter.as_ref();
    let seg = &fx["segments"];
    let got = [
        utf16_len(&note.source.bom),
        fm.map_or(0, |f| utf16_len(&f.open)),
        fm.map_or(0, |f| utf16_len(&f.yaml)),
        fm.map_or(0, |f| utf16_len(&f.close)),
        utf16_len(&note.source.body),
    ];
    let want: Vec<usize> = ["bom", "open", "yaml", "close", "body"]
        .iter()
        .map(|k| seg[*k].as_u64().unwrap_or(u64::MAX) as usize)
        .collect();
    eq("segments", got.to_vec(), want)?;
    eq(
        "frontmatter",
        note.metadata.state.as_str(),
        str_of(fx, "frontmatter"),
    )?;
    eq("id", note.id.clone(), fx["id"].as_str().map(str::to_string))?;
    eq(
        "bom",
        !note.source.bom.is_empty(),
        fx["bom"].as_bool().unwrap_or(false),
    )?;
    let eol = match str_of(fx, "lineEnding") {
        "lf" => "\n",
        "crlf" => "\r\n",
        _ => "\r",
    };
    eq("lineEnding", note.line_ending, eol)?;
    eq(
        "finalNewline",
        note.final_newline,
        fx["finalNewline"].as_bool().unwrap_or(false),
    )?;
    eq(
        "unknownKeys",
        note.metadata.unknown_keys.clone(),
        strings(&fx["unknownKeys"]),
    )?;
    let invalid: Vec<String> = note
        .metadata
        .invalid_keys
        .iter()
        .map(|k| k.as_str().to_string())
        .collect();
    eq("invalidKeys", invalid, strings(&fx["invalidKeys"]))?;
    eq(
        "readOnly",
        note.read_only.map(|r| r.as_str().to_string()),
        fx["readOnly"].as_str().map(str::to_string),
    )?;
    if fx.get("topics").is_some() {
        eq(
            "topics",
            note.metadata.known.topics.clone().unwrap_or_default(),
            strings(&fx["topics"]),
        )?;
    }
    if fx.get("localLabels").is_some() {
        eq(
            "localLabels",
            note_local_labels(&note.metadata.known),
            strings(&fx["localLabels"]),
        )?;
    }
    if let Some(want) = fx.get("aiChat") {
        eq(
            "aiChat",
            note.metadata.known.ai_chat_id(),
            want.as_str().map(str::to_string),
        )?;
    }
    eq(
        "displayTitle",
        display_title(&note),
        str_of(fx, "displayTitle").to_string(),
    )?;
    if let Some(labels) = fx.get("labels").and_then(Value::as_array) {
        // The note's label set: the vault's plus its local labels (FORMAT.md 6.2).
        let set = note_label_set(&note.metadata.known, label_set);
        let got: Vec<(String, bool)> = find_labels(markdown_body(&note), &set)
            .into_iter()
            .map(|l| (l.name, l.resolved))
            .collect();
        let want: Vec<(String, bool)> = labels
            .iter()
            .map(|l| {
                (
                    str_of(l, "name").to_string(),
                    l["resolved"].as_bool().unwrap_or(false),
                )
            })
            .collect();
        eq("labels", got, want)?;
    }
    if let Some(boxes) = fx.get("checkboxes").and_then(Value::as_array) {
        let got: Vec<bool> = find_checkboxes(markdown_body(&note))
            .iter()
            .map(|c| c.checked)
            .collect();
        let want: Vec<bool> = boxes
            .iter()
            .map(|c| c["checked"].as_bool().unwrap_or(false))
            .collect();
        eq("checkboxes", got, want)?;
    }
    Ok(())
}

fn apply_op(text: &mut Option<String>, op: &Value, label_set: &[String]) -> Result<(), EditError> {
    let cur = text.clone().unwrap_or_default();
    let index = op["index"].as_u64().unwrap_or(0) as usize;
    let next = match str_of(op, "op") {
        "toggleCheckbox" => toggle_note_checkbox(&cur, index, op["at"].as_str(), label_set, None)?,
        "resolveLabel" => resolve_note_label(&cur, label_set, index, op["at"].as_str())?,
        "unresolveLabel" => unresolve_note_label(&cur, label_set, index)?,
        "renameLabel" => rename_note_label(&cur, str_of(op, "from"), str_of(op, "to"))?.text,
        "create" => create_note_text(
            &patch_of(op["meta"].as_object().expect("meta")),
            str_of(op, "body"),
        )?,
        "adopt" => adopt_note(
            &cur,
            str_of(op, "id"),
            str_of(op, "created"),
            str_of(op, "updated"),
        )?,
        "set" => {
            let key = NoteKey::from_name(str_of(op, "key")).expect("key");
            set_metadata_value(&cur, key, meta_value(&op["value"]), EditOptions::default())?
        }
        "remove" => {
            let key = NoteKey::from_name(str_of(op, "key")).expect("key");
            remove_metadata_key(&cur, key, EditOptions::default())?
        }
        other => panic!("unknown op {other}"),
    };
    *text = Some(next);
    Ok(())
}

fn check_stamp_read(r: &Runner, c: &Value, label_set: &[String]) -> Check {
    let text = r.load(str_of(c, "input"));
    let note = parse_note(&text);
    let body = markdown_body(&note);
    let boxes: Vec<(bool, Option<String>)> = find_checkboxes(body)
        .into_iter()
        .map(|x| (x.checked, x.resolved_at))
        .collect();
    let want_boxes: Vec<(bool, Option<String>)> = c["checkboxes"]
        .as_array()
        .expect("checkboxes")
        .iter()
        .map(|x| {
            (
                x["checked"].as_bool().unwrap_or(false),
                x["resolvedAt"].as_str().map(str::to_string),
            )
        })
        .collect();
    eq("checkboxes", boxes, want_boxes)?;
    let labels: Vec<(String, bool, Option<String>)> = find_label_matches(body, label_set)
        .into_iter()
        .map(|x| (x.name, x.resolved, x.resolved_at))
        .collect();
    let want_labels: Vec<(String, bool, Option<String>)> = c["labels"]
        .as_array()
        .expect("labels")
        .iter()
        .map(|x| {
            (
                str_of(x, "name").to_string(),
                x["resolved"].as_bool().unwrap_or(false),
                x["resolvedAt"].as_str().map(str::to_string),
            )
        })
        .collect();
    eq("labels", labels, want_labels)
}

fn check_edit(r: &Runner, c: &Value, label_set: &[String]) -> Check {
    let mut text: Option<String> = c["input"].as_str().map(|p| r.load(p));
    let ops = c["ops"].as_array().expect("ops");
    if let Some(want) = c["error"].as_str() {
        let mut reason = None;
        for op in ops {
            if let Err(e) = apply_op(&mut text, op, label_set) {
                reason = Some(e.reason.as_str().to_string());
                break;
            }
        }
        return eq("error", reason, Some(want.to_string()));
    }
    for op in ops {
        apply_op(&mut text, op, label_set).map_err(|e| format!("unexpected refusal: {e}"))?;
    }
    let expected = r.load(str_of(c, "output"));
    let got = text.unwrap_or_default();
    if got == expected {
        Ok(())
    } else {
        Err(format!(
            "output differs\n--- got ---\n{got:?}\n--- want ---\n{expected:?}"
        ))
    }
}

fn check_scalar(c: &Value) -> Check {
    let value = str_of(c, "value");
    let flow = str_of(c, "context") == "topic";
    eq(
        "yaml",
        format_yaml_string(value, flow),
        str_of(c, "yaml").to_string(),
    )?;
    // And it reads back as the same string.
    let yaml = str_of(c, "yaml");
    if flow {
        let note = parse_note(&format!("---\ntopics: [{yaml}]\n---\n"));
        let want: Vec<String> = [value.trim()]
            .iter()
            .filter(|s| !s.is_empty())
            .map(|s| (*s).to_string())
            .collect();
        eq(
            "topics",
            note.metadata.known.topics.unwrap_or_default(),
            want,
        )
    } else {
        let note = parse_note(&format!("---\ntitle: {yaml}\n---\n"));
        eq("title", note.metadata.known.title, Some(value.to_string()))
    }
}

fn check_filename(r: &Runner, c: &Value) -> Check {
    let strategy = FilenameStrategy::from_name(str_of(c, "strategy")).expect("strategy");
    let name = if let Some(input) = c["input"].as_str() {
        let note = parse_note(&r.load(input));
        let title = display_title(&note);
        let id = note.metadata.known.id.clone().unwrap_or_default();
        let src = FileNameSource {
            title: &title,
            id: &id,
            created: note.metadata.known.created.as_deref(),
            modified_date: None,
        };
        file_name_for(&src, strategy)
    } else {
        let m = &c["meta"];
        let src = FileNameSource {
            title: str_of(m, "title"),
            id: str_of(m, "id"),
            created: m["created"].as_str(),
            modified_date: None,
        };
        file_name_for(&src, strategy)
    };
    eq("name", name, str_of(c, "name").to_string())
}

/// The set-then-remove property of the TS suite: adding an absent key and removing it again
/// gives the fixture back.
fn check_setremove(r: &Runner, file: &str) -> Check {
    let text = r.load(file);
    let note = parse_note(&text);
    let blocked = note.read_only.is_some()
        || note.metadata.state.as_str() == "invalid"
        || note.metadata.invalid_keys.contains(&NoteKey::Id);
    if blocked {
        return match update_metadata(
            &text,
            &Patch::new().set(NoteKey::Pinned, MetaValue::Bool(true)),
            EditOptions::default(),
        ) {
            Err(_) => Ok(()),
            Ok(_) => Err("expected a refusal".into()),
        };
    }
    let values: Vec<(NoteKey, MetaValue)> = vec![
        (NoteKey::Title, MetaValue::str("새 제목: test")),
        (
            NoteKey::Topics,
            MetaValue::List(vec!["a".into(), "b c".into()]),
        ),
        (NoteKey::Color, MetaValue::str("red")),
        (NoteKey::Shape, MetaValue::str("circle")),
        (NoteKey::Code, MetaValue::str("ts")),
        (NoteKey::Pinned, MetaValue::Bool(true)),
        (NoteKey::Archived, MetaValue::Bool(true)),
        (NoteKey::Overview, MetaValue::Bool(true)),
        (NoteKey::Source, MetaValue::str("x.txt")),
        (
            NoteKey::AiChat,
            MetaValue::str("01JFE3A4B5C6D7E8F9G0H1J2K4"),
        ),
    ];
    for (key, value) in values {
        if note.entries.iter().any(|e| e.key == key.as_str()) {
            continue;
        }
        let edited = update_metadata(
            &text,
            &Patch::new().set(key, value.clone()),
            EditOptions::default(),
        )
        .map_err(|e| format!("{}: {e}", key.as_str()))?;
        let re = parse_note(&edited);
        eq("body", re.source.body.clone(), note.source.body.clone())?;
        eq("bom", re.source.bom.clone(), note.source.bom.clone())?;
        let got = match key {
            NoteKey::Title => re.metadata.known.title.clone().map(MetaValue::Str),
            NoteKey::Topics => re.metadata.known.topics.clone().map(MetaValue::List),
            NoteKey::Color => re.metadata.known.color.clone().map(MetaValue::Str),
            NoteKey::Shape => re.metadata.known.shape.clone().map(MetaValue::Str),
            NoteKey::Code => match &re.metadata.known.code {
                Some(postapad_core::format::CodeMode::Language(s)) => {
                    Some(MetaValue::Str(s.clone()))
                }
                Some(postapad_core::format::CodeMode::Bool(b)) => Some(MetaValue::Bool(*b)),
                None => None,
            },
            NoteKey::Pinned => re.metadata.known.pinned.map(MetaValue::Bool),
            NoteKey::Archived => re.metadata.known.archived.map(MetaValue::Bool),
            NoteKey::Overview => re.metadata.known.overview.map(MetaValue::Bool),
            NoteKey::Source => re.metadata.known.source.clone().map(MetaValue::Str),
            NoteKey::AiChat => re.metadata.known.ai_chat.clone().map(MetaValue::Str),
            _ => None,
        };
        eq("read back", got, Some(value))?;
        if note.metadata.state.as_str() == "valid" {
            let back = update_metadata(&edited, &Patch::new().remove(key), EditOptions::default())
                .map_err(|e| format!("{}: {e}", key.as_str()))?;
            eq("set then remove", back, text.clone())?;
        }
    }
    Ok(())
}

// Corpus file names are lowercase by convention.
fn has_md_extension(name: &str) -> bool {
    std::path::Path::new(name)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"))
}

fn md_files(dir: &Path, prefix: &str, out: &mut Vec<String>) {
    let mut names: Vec<String> = fs::read_dir(dir)
        .expect("read_dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| has_md_extension(n) && n != "README.md")
        .collect();
    names.sort();
    out.extend(names.into_iter().map(|n| format!("{prefix}{n}")));
}

// ---------------------------------------------------------------------------
// Labels corpus (`fixtures/labels/manifest.json`, docs/FORMAT.md 5.4)

fn labels_load(base: &Path, rel: &str) -> String {
    let bytes = fs::read(base.join(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}"));
    String::from_utf8(bytes).unwrap_or_else(|e| panic!("{rel} is not UTF-8: {e}"))
}

fn check_labels_parse(base: &Path, c: &Value) -> Check {
    let status = str_of(c, "status");
    match parse_labels_file(&labels_load(base, str_of(c, "file"))) {
        LabelsFileParse::Invalid { error, .. } => {
            eq("status", "invalid", status)?;
            eq("error", error.code(), str_of(c, "error"))
        }
        LabelsFileParse::Ok {
            status: s, entries, ..
        } => {
            let got = match s {
                LabelsFileStatus::Valid => "valid",
                LabelsFileStatus::UnsupportedVersion => "unsupported-version",
            };
            eq("status", got, status)?;
            let got_entries: Vec<Value> = entries
                .iter()
                .map(|e| {
                    serde_json::json!({
                        "name": e.name, "color": e.color, "slot": e.slot, "usable": e.usable,
                    })
                })
                .collect();
            eq("entries", Value::Array(got_entries), c["entries"].clone())?;
            let got_resolved: Vec<Value> = resolve_labels(&entries)
                .iter()
                .map(|l| serde_json::json!({ "name": l.name, "color": l.color, "slot": l.slot }))
                .collect();
            eq(
                "resolved",
                Value::Array(got_resolved),
                c["resolved"].clone(),
            )
        }
    }
}

fn labels_of_case(c: &Value, continue_all: bool) -> Vec<LabelsFileLabel> {
    c["labels"]
        .as_array()
        .expect("labels")
        .iter()
        .enumerate()
        .map(|(i, l)| LabelsFileLabel {
            name: str_of(l, "name").to_string(),
            color: l["color"].as_str().map(str::to_string),
            slot: l["slot"].as_u64().map(|s| u8::try_from(s).expect("slot")),
            from: if continue_all {
                Some(i)
            } else {
                l["from"]
                    .as_u64()
                    .map(|f| usize::try_from(f).expect("from"))
            },
        })
        .collect()
}

fn check_labels_write(base: &Path, c: &Value) -> Check {
    let input = c["input"].as_str().map(|f| labels_load(base, f));
    let labels = labels_of_case(c, false);
    let result = write_labels_file(input.as_deref(), &labels);
    if let Some(err) = c["error"].as_str() {
        return match result {
            Err(e) => eq("error", e.code(), err),
            Ok(_) => Err("expected a refused write".into()),
        };
    }
    let out = result.map_err(|e| format!("write refused: {e}"))?;
    let want = labels_load(base, str_of(c, "output"));
    eq("output", out.clone(), want)?;
    // The result reads back as the labels that were written.
    let LabelsFileParse::Ok { entries, .. } = parse_labels_file(&out) else {
        return Err("output does not read back".into());
    };
    eq(
        "names",
        entries.iter().map(|e| e.name.clone()).collect::<Vec<_>>(),
        labels.iter().map(|l| l.name.clone()).collect::<Vec<_>>(),
    )?;
    // Writing the result again with every entry continued is the identity.
    let again = write_labels_file(Some(&out), &labels_of_case(c, true))
        .map_err(|e| format!("rewrite refused: {e}"))?;
    eq("idempotent", again, out)
}

fn run_labels_corpus(r: &mut Runner) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/labels");
    let manifest: Value =
        serde_json::from_slice(&fs::read(base.join("manifest.json")).expect("labels manifest"))
            .expect("labels manifest JSON");
    for c in manifest["parse"].as_array().expect("parse") {
        let name = format!("labels-parse/{}", str_of(c, "id"));
        r.case("labels-parse", name, |_| check_labels_parse(&base, c));
    }
    for c in manifest["writes"].as_array().expect("writes") {
        let name = format!("labels-writes/{}", str_of(c, "id"));
        r.case("labels-writes", name, |_| check_labels_write(&base, c));
    }
}

// ---------------------------------------------------------------------------
// Links corpus (`fixtures/links/manifest.json`, docs/FORMAT.md 6.3)

/// UTF-16 offset of every UTF-8 byte offset of `text` (character boundaries only).
fn utf16_table(text: &str) -> Vec<usize> {
    let mut t = vec![usize::MAX; text.len() + 1];
    let mut units = 0;
    for (b, c) in text.char_indices() {
        t[b] = units;
        units += c.len_utf16();
    }
    t[text.len()] = units;
    t
}

fn opt_str(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn num(v: &Value, key: &str) -> usize {
    v[key]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or_else(|| panic!("missing number field {key}"))
}

fn check_links_scan(base: &Path, c: &Value) -> Check {
    let bytes = fs::read(base.join(str_of(c, "file"))).expect("read links fixture");
    let text = String::from_utf8(bytes).expect("UTF-8");
    let note = parse_note(&text);
    if serialize_note(&note.source) != text {
        return Err("round trip differs".into());
    }
    let body = markdown_body(&note);
    let u = utf16_table(body);
    let s = find_links(body);

    let want_notes = c["notes"].as_array().expect("notes");
    eq("note count", s.notes.len(), want_notes.len())?;
    for (n, w) in s.notes.iter().zip(want_notes) {
        let target = match &n.target {
            NoteLinkTarget::Id(id) => ("id", id.clone()),
            NoteLinkTarget::Title(t) => ("title", t.clone()),
        };
        let wt = &w["target"];
        let want_target = if wt["kind"] == "id" {
            ("id", str_of(wt, "id").to_string())
        } else {
            ("title", str_of(wt, "title").to_string())
        };
        eq("note target", target, want_target)?;
        eq("note from", u[n.from], num(w, "from"))?;
        eq("note to", u[n.to], num(w, "to"))?;
        eq("note anchor", n.anchor.clone(), opt_str(&w["anchor"]))?;
        eq("note text", n.text.clone(), opt_str(&w["text"]))?;
        eq("note quote", n.quote, w["quote"].as_bool().unwrap_or(false))?;
    }

    let want_urls = c["urls"].as_array().expect("urls");
    eq("url count", s.urls.len(), want_urls.len())?;
    for (l, w) in s.urls.iter().zip(want_urls) {
        eq("url kind", l.kind.as_str(), str_of(w, "kind"))?;
        eq("url from", u[l.from], num(w, "from"))?;
        eq("url to", u[l.to], num(w, "to"))?;
        eq("url href", l.href.as_str(), str_of(w, "href"))?;
        eq("url url", l.url.as_str(), str_of(w, "url"))?;
        eq("url image", l.image, w["image"].as_bool().unwrap_or(false))?;
        eq(
            "url openable",
            l.openable,
            w["openable"].as_bool().unwrap_or(false),
        )?;
    }

    let want_quotes = c["quotes"].as_array().expect("quotes");
    eq("quote count", s.quotes.len(), want_quotes.len())?;
    for (q, w) in s.quotes.iter().zip(want_quotes) {
        eq("quote link", q.link, num(w, "link"))?;
        eq("quote from", u[q.from], num(w, "from"))?;
        eq("quote to", u[q.to], num(w, "to"))?;
        eq("quote text", q.text.as_str(), str_of(w, "text"))?;
    }

    let want_embeds = c["embeds"].as_array().expect("embeds");
    eq("embed count", s.embeds.len(), want_embeds.len())?;
    for (e, w) in s.embeds.iter().zip(want_embeds) {
        eq("embed from", u[e.from], num(w, "from"))?;
        eq("embed to", u[e.to], num(w, "to"))?;
        eq("embed name", e.name.as_str(), str_of(w, "name"))?;
        eq(
            "embed block",
            e.block,
            w["block"].as_bool().unwrap_or(false),
        )?;
    }
    Ok(())
}

fn check_embed_write(c: &Value) -> Check {
    let name = str_of(c, "name");
    let embed = format_embed(name).ok_or("would not read back")?;
    eq("embed", embed.as_str(), str_of(c, "embed"))?;
    // Alone on a line, the written embed reads back as a block embed of the same name.
    let body = format!("x\n{embed}\r\ny");
    let embeds = find_embeds(&body);
    eq("read back count", embeds.len(), 1)?;
    let e = &embeds[0];
    eq("read back from", e.from, 2)?;
    eq("read back to", e.to, 2 + embed.len())?;
    eq("read back name", e.name.as_str(), name)?;
    eq("read back block", e.block, true)
}

fn check_links_write(c: &Value) -> Check {
    let table = c["table"].as_bool().unwrap_or(false);
    let opts = FormatNoteLinkOptions {
        text: c["text"].as_str(),
        anchor: c["anchor"].as_str(),
        table,
    };
    let link = format_note_link(str_of(c, "noteId"), &opts).ok_or("not a ULID")?;
    eq("link", link.as_str(), str_of(c, "link"))?;
    let body = if table {
        format!("| h |\n| - |\n| {link} |\n")
    } else {
        format!("x {link} y\n")
    };
    let notes = find_links(&body).notes;
    eq("read back count", notes.len(), 1)?;
    let n = &notes[0];
    eq(
        "read back target",
        n.target.clone(),
        NoteLinkTarget::Id(str_of(c, "noteId").to_ascii_uppercase()),
    )?;
    let trimmed = |s: Option<&str>| {
        let t = s
            .unwrap_or("")
            .replace("\r\n", " ")
            .replace(['\n', '\r'], " ");
        let t = t.trim().to_string();
        (!t.is_empty()).then_some(t)
    };
    eq(
        "read back anchor",
        n.anchor.clone(),
        trimmed(c["anchor"].as_str()),
    )?;
    eq(
        "read back text",
        n.text.clone(),
        trimmed(c["text"].as_str()),
    )
}

fn check_links_resolve(c: &Value) -> Check {
    let notes = c["notes"].as_array().expect("notes");
    let mut offsets = BTreeMap::new();
    let mut ix = BacklinkIndex::new();
    for n in notes {
        let body = str_of(n, "body");
        offsets.insert(str_of(n, "key").to_string(), utf16_table(body));
        let scan = find_links(body);
        ix.update(LinkSource {
            key: str_of(n, "key").to_string(),
            id: opt_str(&n["id"]),
            title: str_of(n, "title").to_string(),
            trashed: n["trashed"].as_bool().unwrap_or(false),
            links: scan.notes,
            embeds: scan.note_embeds,
        });
    }
    let from16 = |source: &str, from: usize| offsets[source][from];
    for w in c["resolve"].as_array().expect("resolve") {
        let t = &w["target"];
        let target = if t["kind"] == "id" {
            NoteLinkTarget::Id(str_of(t, "id").to_string())
        } else {
            NoteLinkTarget::Title(str_of(t, "title").to_string())
        };
        let got = ix.resolve(&target);
        eq("state", got.state.as_str(), str_of(w, "state"))?;
        eq("keys", got.keys, strings(&w["keys"]))?;
    }
    for n in notes {
        let key = str_of(n, "key");
        let want: Vec<(String, usize)> = c["backlinks"]
            .as_array()
            .expect("backlinks")
            .iter()
            .filter(|b| b["key"] == key)
            .flat_map(|b| b["links"].as_array().expect("links").iter())
            .map(|l| (str_of(l, "source").to_string(), num(l, "from")))
            .collect();
        let got: Vec<(String, usize)> = ix
            .backlinks(key)
            .into_iter()
            .map(|b| (b.source.clone(), from16(&b.source, b.link.from)))
            .collect();
        eq("backlinks", got, want)?;
    }
    let got_all: Vec<(String, usize, String)> = ix
        .broken()
        .into_iter()
        .map(|b| {
            (
                b.source.clone(),
                from16(&b.source, b.link.from),
                b.state.as_str().to_string(),
            )
        })
        .collect();
    let want: Vec<(String, usize, String)> = c["broken"]
        .as_array()
        .expect("broken")
        .iter()
        .map(|b| {
            (
                str_of(b, "source").to_string(),
                num(b, "from"),
                str_of(b, "state").to_string(),
            )
        })
        .collect();
    for n in notes {
        let key = str_of(n, "key");
        let got: Vec<(usize, String)> = ix
            .broken_from(key)
            .into_iter()
            .map(|p| (from16(key, p.link.from), p.state.as_str().to_string()))
            .collect();
        let want_own: Vec<(usize, String)> = want
            .iter()
            .filter(|w| w.0 == key)
            .map(|w| (w.1, w.2.clone()))
            .collect();
        eq("broken_from", got, want_own)?;
    }
    eq("broken", got_all, want)
}

fn check_note_embed_scan(c: &Value) -> Check {
    let body = str_of(c, "body");
    let u = utf16_table(body);
    let s = find_links(body);
    let want = c["noteEmbeds"].as_array().expect("noteEmbeds");
    eq("note embed count", s.note_embeds.len(), want.len())?;
    for (e, w) in s.note_embeds.iter().zip(want) {
        eq("note embed from", u[e.from], num(w, "from"))?;
        eq("note embed to", u[e.to], num(w, "to"))?;
        eq("note embed id", e.id.as_str(), str_of(w, "id"))?;
        eq("note embed anchor", e.anchor.clone(), opt_str(&w["anchor"]))?;
        eq("note embed text", e.text.clone(), opt_str(&w["text"]))?;
        eq(
            "note embed block",
            e.block,
            w["block"].as_bool().unwrap_or(false),
        )?;
        // A note embed is not one of the note's links.
        if s.notes.iter().any(|n| n.from >= e.from && n.from < e.to) {
            return Err("note embed counted as a note link".into());
        }
    }
    let want_embeds = c["embeds"].as_array().expect("embeds");
    eq("embed count", s.embeds.len(), want_embeds.len())?;
    for (e, w) in s.embeds.iter().zip(want_embeds) {
        eq("embed from", u[e.from], num(w, "from"))?;
        eq("embed to", u[e.to], num(w, "to"))?;
        eq("embed name", e.name.as_str(), str_of(w, "name"))?;
        eq(
            "embed block",
            e.block,
            w["block"].as_bool().unwrap_or(false),
        )?;
    }
    Ok(())
}

fn check_note_embed_attachment_write(c: &Value) -> Check {
    let name = str_of(c, "name");
    let embed = format_embed(name).ok_or("would not read back")?;
    eq("embed", embed.as_str(), str_of(c, "embed"))?;
    // It reads back as an attachment embed of the same name, never as a note embed.
    let s = find_links(&format!(
        "x
{embed}
y"
    ));
    eq("note embeds", s.note_embeds.len(), 0)?;
    eq("embeds", s.embeds.len(), 1)?;
    let e = &s.embeds[0];
    eq("from", e.from, 2)?;
    eq("to", e.to, 2 + embed.len())?;
    eq("name", e.name.as_str(), name)?;
    eq("block", e.block, true)
}

fn check_note_embed_flatten(c: &Value) -> Check {
    let notes = c["notes"].as_array().expect("notes").iter().map(|n| {
        let (code, language) = match &n["code"] {
            Value::Bool(b) => (*b, None),
            Value::String(s) => (!s.is_empty(), Some(s.clone()).filter(|s| !s.is_empty())),
            _ => (false, None),
        };
        FlattenNote {
            key: str_of(n, "key").to_string(),
            id: opt_str(&n["id"]),
            trashed: n["trashed"].as_bool().unwrap_or(false),
            code,
            language,
            body: str_of(n, "body").to_string(),
        }
    });
    let vault = FlattenVault::new(notes);
    eq(
        "output",
        flatten_body(str_of(c, "root"), &vault),
        str_of(c, "output").to_string(),
    )
}

fn run_links_corpus(r: &mut Runner) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/links");
    let manifest: Value =
        serde_json::from_slice(&fs::read(base.join("manifest.json")).expect("links manifest"))
            .expect("links manifest JSON");
    for c in manifest["scan"].as_array().expect("scan") {
        let name = format!("links-scan/{}", str_of(c, "id"));
        r.case("links-scan", name, |_| check_links_scan(&base, c));
    }
    for c in manifest["writes"].as_array().expect("writes") {
        let name = format!("links-writes/{}", str_of(c, "id"));
        r.case("links-writes", name, |_| check_links_write(c));
    }
    for c in manifest["embedWrites"].as_array().expect("embedWrites") {
        let name = format!("links-embedWrites/{}", str_of(c, "id"));
        r.case("links-embedWrites", name, |_| check_embed_write(c));
    }
    for c in manifest["openable"].as_array().expect("openable") {
        let name = format!("links-openable/{}", str_of(c, "id"));
        r.case("links-openable", name, |_| {
            eq(
                "openable",
                is_openable_url(str_of(c, "url")),
                c["openable"].as_bool().unwrap_or(false),
            )
        });
    }
    for c in manifest["resolve"].as_array().expect("resolve") {
        let name = format!("links-resolve/{}", str_of(c, "id"));
        r.case("links-resolve", name, |_| check_links_resolve(c));
    }
    let ne = &manifest["noteEmbeds"];
    for c in ne["scan"].as_array().expect("noteEmbeds scan") {
        let name = format!("links-noteEmbeds/scan/{}", str_of(c, "id"));
        r.case("links-noteEmbeds", name, |_| check_note_embed_scan(c));
    }
    for c in ne["attachmentWrites"].as_array().expect("attachmentWrites") {
        let name = format!("links-noteEmbeds/attachmentWrites/{}", str_of(c, "id"));
        r.case("links-noteEmbeds", name, |_| {
            check_note_embed_attachment_write(c)
        });
    }
    for c in ne["titles"].as_array().expect("titles") {
        let name = format!("links-noteEmbeds/titles/{}", str_of(c, "id"));
        r.case("links-noteEmbeds", name, |_| {
            eq(
                "title",
                derive_title(str_of(c, "body"), false),
                str_of(c, "title").to_string(),
            )
        });
    }
    for c in ne["flatten"].as_array().expect("flatten") {
        let name = format!("links-noteEmbeds/flatten/{}", str_of(c, "id"));
        r.case("links-noteEmbeds", name, |_| check_note_embed_flatten(c));
    }
}

fn run_dates_corpus(r: &mut Runner, dates: &Value) {
    let set = strings(&dates["labelSet"]);
    for c in dates["reads"].as_array().expect("dates reads") {
        r.case("dates", format!("dates/reads/{}", str_of(c, "id")), |_| {
            let got: Vec<(usize, Option<String>, Option<String>)> =
                find_dated_lines(str_of(c, "body"))
                    .into_iter()
                    .map(|d| (d.line, d.start.map(|m| m.time), d.due.map(|m| m.time)))
                    .collect();
            let want: Vec<(usize, Option<String>, Option<String>)> = c["lines"]
                .as_array()
                .expect("lines")
                .iter()
                .map(|x| {
                    (
                        x["line"].as_u64().expect("line") as usize,
                        x["start"].as_str().map(str::to_string),
                        x["due"].as_str().map(str::to_string),
                    )
                })
                .collect();
            eq("lines", got, want)
        });
    }
    for c in dates["keys"].as_array().expect("dates keys") {
        r.case("dates", format!("dates/keys/{}", str_of(c, "id")), |_| {
            let note = parse_note(str_of(c, "text"));
            let k = &note.metadata.known;
            eq(
                "start",
                k.start.clone(),
                c["start"].as_str().map(str::to_string),
            )?;
            eq("due", k.due.clone(), c["due"].as_str().map(str::to_string))
        });
    }
    for c in dates["keyEdits"].as_array().expect("dates keyEdits") {
        r.case(
            "dates",
            format!("dates/keyEdits/{}", str_of(c, "id")),
            |_| {
                let mut text = Some(str_of(c, "text").to_string());
                for op in c["ops"].as_array().expect("ops") {
                    apply_op(&mut text, op, &set).map_err(|e| e.message)?;
                }
                eq(
                    "output",
                    text.unwrap_or_default(),
                    str_of(c, "output").to_string(),
                )
            },
        );
    }
    for c in dates["edits"].as_array().expect("dates edits") {
        r.case("dates", format!("dates/edits/{}", str_of(c, "id")), |_| {
            let mut body = str_of(c, "body").to_string();
            for op in c["ops"].as_array().expect("ops") {
                let name = str_of(op, "op");
                body = if name == "toggleCheckbox" {
                    let index = op["index"].as_u64().unwrap_or(0) as usize;
                    postapad_core::content::toggle_checkbox(
                        &body,
                        index,
                        op["at"].as_str(),
                        &set,
                        op["doneAt"].as_str(),
                    )
                } else {
                    let kind = if name == "setDue" {
                        DateKind::Due
                    } else {
                        DateKind::Start
                    };
                    let line = op["line"].as_u64().expect("line") as usize;
                    set_line_date(&body, line, kind, op["time"].as_str(), &set)
                };
            }
            eq("output", body, str_of(c, "output").to_string())
        });
    }
    for c in dates["titles"].as_array().expect("dates titles") {
        r.case("dates", format!("dates/titles/{}", str_of(c, "id")), |_| {
            eq(
                "title",
                derive_title(str_of(c, "body"), false),
                str_of(c, "title").to_string(),
            )
        });
    }
}

fn main() -> ExitCode {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/format");
    let mut r = Runner {
        base,
        results: Vec::new(),
    };
    let manifest = r.read_json("manifest.json");
    let label_set = strings(&r.read_json("expected.json")["labelSet"]);
    println!(
        "running corpus (format version {})",
        manifest["formatVersion"]
    );

    for exp_file in strings(&manifest["parse"]) {
        let dir = Path::new(&exp_file)
            .parent()
            .and_then(Path::to_str)
            .unwrap_or("")
            .to_string();
        let exp = r.read_json(&exp_file);
        let set = strings(&exp["labelSet"]);
        for fx in exp["fixtures"].as_array().expect("fixtures") {
            let rel = if dir.is_empty() {
                str_of(fx, "file").to_string()
            } else {
                format!("{dir}/{}", str_of(fx, "file"))
            };
            let name = format!("parse/{}", rel.trim_end_matches(".md"));
            r.case("parse", name, |r| check_parse(r, &rel, fx, &set));
        }
    }

    let mut files = Vec::new();
    md_files(&r.base, "", &mut files);
    md_files(&r.base.join("edit"), "edit/", &mut files);
    for rel in files {
        let name = format!("roundtrip/{}", rel.trim_end_matches(".md"));
        r.case("roundtrip", name, |r| {
            let text = r.load(&rel);
            if serialize_note(&parse_note(&text).source) == text {
                Ok(())
            } else {
                Err("round trip differs".into())
            }
        });
    }

    for c in manifest["edits"].as_array().expect("edits") {
        let name = format!("edits/{}", str_of(c, "id"));
        r.case("edits", name, |r| check_edit(r, c, &label_set));
    }
    for c in manifest["yamlScalars"].as_array().expect("yamlScalars") {
        r.case(
            "yamlScalars",
            format!("yamlScalars/{}", str_of(c, "id")),
            |_| check_scalar(c),
        );
    }
    for c in manifest["sanitize"].as_array().expect("sanitize") {
        r.case("sanitize", format!("sanitize/{}", str_of(c, "id")), |_| {
            eq(
                "stem",
                sanitize_title(str_of(c, "title")),
                str_of(c, "stem").to_string(),
            )
        });
    }
    for c in manifest["filenames"].as_array().expect("filenames") {
        r.case("filenames", format!("filenames/{}", str_of(c, "id")), |r| {
            check_filename(r, c)
        });
    }
    for c in manifest["collisions"].as_array().expect("collisions") {
        r.case(
            "collisions",
            format!("collisions/{}", str_of(c, "id")),
            |_| {
                let existing = strings(&c["existing"]);
                let got = resolve_collision(str_of(c, "name"), &existing, c["own"].as_str());
                eq("result", got, str_of(c, "result").to_string())
            },
        );
    }
    let stamps = &manifest["stamps"];
    for c in stamps["reads"].as_array().expect("stamps reads") {
        r.case("stamps", format!("stamps/reads/{}", str_of(c, "id")), |r| {
            check_stamp_read(r, c, &label_set)
        });
    }
    for c in stamps["edits"].as_array().expect("stamps edits") {
        r.case("stamps", format!("stamps/edits/{}", str_of(c, "id")), |r| {
            check_edit(r, c, &label_set)
        });
    }
    for c in stamps["titles"].as_array().expect("stamps titles") {
        r.case(
            "stamps",
            format!("stamps/titles/{}", str_of(c, "id")),
            |_| {
                eq(
                    "title",
                    derive_title(str_of(c, "body"), false),
                    str_of(c, "title").to_string(),
                )
            },
        );
    }
    run_dates_corpus(&mut r, &manifest["dates"]);
    let all_fixtures: Vec<String> = r.read_json("expected.json")["fixtures"]
        .as_array()
        .expect("fixtures")
        .iter()
        .map(|f| str_of(f, "file").to_string())
        .collect();
    for file in all_fixtures {
        r.case(
            "setremove",
            format!("setremove/{}", file.trim_end_matches(".md")),
            |r| check_setremove(r, &file),
        );
    }

    run_labels_corpus(&mut r);
    run_links_corpus(&mut r);

    let mut counts: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    let mut failed = false;
    for (section, name, res) in &r.results {
        let e = counts.entry(section.as_str()).or_default();
        e.0 += 1;
        if let Err(msg) = res {
            failed = true;
            println!("\n---- {name} ----\n{msg}\n");
        } else {
            e.1 += 1;
        }
    }
    println!("\ncorpus summary (passed/total):");
    for (section, (total, passed)) in &counts {
        println!("  {section}: {passed}/{total}");
    }
    if failed {
        println!("\ncorpus result: FAILED");
        ExitCode::FAILURE
    } else {
        println!("\ncorpus result: ok");
        ExitCode::SUCCESS
    }
}
