//! `postapad debug ...`: canonical JSON views of the note core, used by the differential fuzz job
//! (`scripts/diff-fuzz.mjs`) to compare this implementation with the TypeScript core.
//!
//! The JSON is compact with object keys in sorted order, offsets are UTF-16 code units (the unit
//! of the corpus and of the editor), and absent optional values are omitted. `scripts/lib/
//! debug-json.mjs` produces the same shape from the TypeScript core.

use std::io::{BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};

use postapad_core::content::{
    DateKind, DateMark, DatedItemKind, ItemStatus, display_title, find_checkboxes,
    find_dated_items, find_label_matches, note_label_set, note_local_labels, rename_note_label,
    resolve_note_label, set_note_line_date, toggle_note_checkbox, unresolve_note_label,
};
use postapad_core::format::{
    CodeMode, EditOptions, FileNameSource, FilenameStrategy, FrontmatterEntry, MetaValue, NoteKey,
    Patch, adopt_note, collision_key, create_note_text, cut_to_bytes, file_name_for, parse_note,
    remove_metadata_key, resolve_collision, sanitize_title, serialize_note, set_metadata_value,
};
use postapad_core::links::{
    BacklinkIndex, FlattenNote, FlattenVault, FormatNoteLinkOptions, LinkSource, NoteLinkTarget,
    find_links, flatten_note, format_embed, format_note_link, format_quote, is_openable_url,
};
use postapad_core::utf16_len;
use postapad_core::vault::{
    LabelsFileLabel, LabelsFileParse, parse_labels_file, resolve_labels, write_labels_file,
};
use serde_json::{Map, Value, json};

/// Converts UTF-8 byte offsets of one text to UTF-16 offsets in constant time each (a report
/// converts one offset per entry, label and checkbox: per-call counting would be quadratic).
struct U16Offsets {
    /// UTF-16 offset of every byte offset that is a character boundary, `-1` elsewhere.
    table: Vec<i64>,
}

impl U16Offsets {
    fn new(text: &str) -> Self {
        let mut table = vec![-1; text.len() + 1];
        let mut units = 0i64;
        for (b, c) in text.char_indices() {
            table[b] = units;
            units += i64::try_from(c.len_utf16()).unwrap_or(2);
        }
        table[text.len()] = units;
        Self { table }
    }

    /// UTF-16 offset of byte offset `byte`; `-1` when it is not a character boundary.
    fn at(&self, byte: usize) -> i64 {
        self.table.get(byte).copied().unwrap_or(-1)
    }
}

fn eol_name(eol: &str) -> &'static str {
    match eol {
        "\n" => "lf",
        "\r\n" => "crlf",
        "\r" => "cr",
        _ => "other",
    }
}

fn entry_json(u16: &U16Offsets, e: &FrontmatterEntry) -> Value {
    json!({
        "key": e.key,
        "keyRaw": e.key_raw,
        "lineCount": e.line_count,
        "from": u16.at(e.from),
        "to": u16.at(e.to),
        "eol": eol_name(e.eol),
    })
}

/// The links of `body` as the canonical JSON of `scripts/lib/debug-json.mjs`.
fn links_report(u16: &U16Offsets, body: &str) -> Value {
    let scan = find_links(body);
    let notes: Vec<Value> = scan
        .notes
        .iter()
        .map(|n| {
            let target = match &n.target {
                NoteLinkTarget::Id(id) => json!({"kind": "id", "id": id}),
                NoteLinkTarget::Title(t) => json!({"kind": "title", "title": t}),
            };
            json!({
                "from": u16.at(n.from),
                "to": u16.at(n.to),
                "target": target,
                "anchor": n.anchor,
                "text": n.text,
                "quote": n.quote,
            })
        })
        .collect();
    let quotes: Vec<Value> = scan
        .quotes
        .iter()
        .map(
            |q| json!({"link": q.link, "from": u16.at(q.from), "to": u16.at(q.to), "text": q.text}),
        )
        .collect();
    let urls: Vec<Value> = scan
        .urls
        .iter()
        .map(|l| {
            json!({
                "from": u16.at(l.from),
                "to": u16.at(l.to),
                "kind": l.kind.as_str(),
                "href": l.href,
                "url": l.url,
                "image": l.image,
                "openable": l.openable,
            })
        })
        .collect();
    let embeds: Vec<Value> = scan
        .embeds
        .iter()
        .map(|e| {
            json!({"from": u16.at(e.from), "to": u16.at(e.to), "name": e.name, "block": e.block})
        })
        .collect();
    let note_embeds: Vec<Value> = scan
        .note_embeds
        .iter()
        .map(|e| {
            json!({
                "from": u16.at(e.from),
                "to": u16.at(e.to),
                "id": e.id,
                "anchor": e.anchor,
                "text": e.text,
                "block": e.block,
            })
        })
        .collect();
    json!({"embeds": embeds, "noteEmbeds": note_embeds, "notes": notes, "quotes": quotes, "urls": urls})
}

/// The canonical parse report of `text` for the vault label set `labels`.
#[must_use]
pub fn parse_report(text: &str, labels: &[String]) -> Value {
    let note = parse_note(text);
    let src = &note.source;
    let fm = src.frontmatter.as_ref();
    let k = &note.metadata.known;

    let mut known = Map::new();
    let mut put = |name: &str, v: Option<Value>| {
        if let Some(v) = v {
            known.insert(name.to_string(), v);
        }
    };
    put("id", k.id.as_ref().map(|s| json!(s)));
    put("created", k.created.as_ref().map(|s| json!(s)));
    put("updated", k.updated.as_ref().map(|s| json!(s)));
    put("title", k.title.as_ref().map(|s| json!(s)));
    put("topics", k.topics.as_ref().map(|t| json!(t)));
    put("labels", k.labels.as_ref().map(|t| json!(t)));
    put("start", k.start.as_ref().map(|s| json!(s)));
    put("due", k.due.as_ref().map(|s| json!(s)));
    put("color", k.color.as_ref().map(|s| json!(s)));
    put("shape", k.shape.as_ref().map(|s| json!(s)));
    put(
        "code",
        k.code.as_ref().map(|c| match c {
            CodeMode::Bool(b) => json!(b),
            CodeMode::Language(s) => json!(s),
        }),
    );
    put("pinned", k.pinned.map(|b| json!(b)));
    put("archived", k.archived.map(|b| json!(b)));
    put("overview", k.overview.map(|b| json!(b)));
    put("source", k.source.as_ref().map(|s| json!(s)));
    put("ai-chat", k.ai_chat.as_ref().map(|s| json!(s)));
    put("postapad", k.postapad.map(|v| json!(v)));

    let body_u16 = U16Offsets::new(&src.body);
    // The note's label set: the vault's plus its local labels (FORMAT.md 6.2).
    let note_set = note_label_set(k, labels);
    let labels_json: Vec<Value> = find_label_matches(&src.body, &note_set)
        .iter()
        .map(|l| {
            let mut o = json!({
                "name": l.name,
                "resolved": l.resolved,
                "resolvedAt": l.resolved_at,
                "from": body_u16.at(l.from),
                "to": body_u16.at(l.to),
            });
            if let Some((a, b)) = l.wrap {
                o["wrap"] = json!({"from": body_u16.at(a), "to": body_u16.at(b)});
            }
            o
        })
        .collect();
    let boxes: Vec<Value> = find_checkboxes(&src.body)
        .iter()
        .map(|c| {
            json!({
                "line": c.line,
                "from": body_u16.at(c.from),
                "offset": body_u16.at(c.offset),
                "checked": c.checked,
                "text": c.text,
                "resolvedAt": c.resolved_at,
            })
        })
        .collect();
    let mark_json = |m: &Option<DateMark>| {
        m.as_ref().map(|m| {
            json!({
                "from": body_u16.at(m.from),
                "to": body_u16.at(m.to),
                "time": m.time,
                "valid": m.valid,
            })
        })
    };
    let dates_json: Vec<Value> = if note.metadata.known.is_code_note() {
        Vec::new()
    } else {
        find_dated_items(&src.body, labels)
            .iter()
            .map(|i| {
                json!({
                    "checkbox": i.checkbox,
                    "doneAt": i.done_at,
                    "due": mark_json(&i.due),
                    "from": body_u16.at(i.from),
                    "kind": match i.kind {
                        DatedItemKind::Task => "task",
                        DatedItemKind::Line => "line",
                        DatedItemKind::Heading => "heading",
                    },
                    "labels": i.labels,
                    "line": i.line,
                    "start": mark_json(&i.start),
                    "status": i.status.map(|s| match s {
                        ItemStatus::Open => "open",
                        ItemStatus::Done => "done",
                    }),
                    "text": i.text,
                    "to": body_u16.at(i.to),
                })
            })
            .collect()
    };
    let links_json = links_report(&body_u16, &src.body);
    let invalid: Vec<&str> = note
        .metadata
        .invalid_keys
        .iter()
        .map(|k| k.as_str())
        .collect();
    let text_u16 = U16Offsets::new(text);
    let entries: Vec<Value> = note
        .entries
        .iter()
        .map(|e| entry_json(&text_u16, e))
        .collect();

    json!({
        "bom": !src.bom.is_empty(),
        "checkboxes": boxes,
        "dates": dates_json,
        "displayTitle": display_title(&note),
        "entries": entries,
        "finalNewline": note.final_newline,
        "frontmatter": note.metadata.state.as_str(),
        "id": note.id,
        "invalidKeys": invalid,
        "known": known,
        "labels": labels_json,
        "localLabels": note_local_labels(k),
        "lineEnding": eol_name(note.line_ending),
        "links": links_json,
        "readOnly": note.read_only.map(postapad_core::format::ReadOnlyReason::as_str),
        "roundTrip": serialize_note(src) == text,
        "segments": {
            "bom": utf16_len(&src.bom),
            "open": fm.map_or(0, |f| utf16_len(&f.open)),
            "yaml": fm.map_or(0, |f| utf16_len(&f.yaml)),
            "close": fm.map_or(0, |f| utf16_len(&f.close)),
            "body": utf16_len(&src.body),
        },
        "unknownKeys": note.metadata.unknown_keys,
    })
}

fn str_of<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v[key]
        .as_str()
        .ok_or_else(|| format!("missing string field {key}"))
}

fn meta_value(v: &Value) -> Result<Option<MetaValue>, String> {
    Ok(match v {
        Value::Null => None,
        Value::String(s) => Some(MetaValue::Str(s.clone())),
        Value::Bool(b) => Some(MetaValue::Bool(*b)),
        Value::Number(x) => Some(MetaValue::Int(x.as_i64().unwrap_or(i64::MIN))),
        Value::Array(a) => Some(MetaValue::List(
            a.iter()
                .map(|x| x.as_str().unwrap_or("").to_string())
                .collect(),
        )),
        Value::Object(_) => return Err("object value".into()),
    })
}

fn key_of(op: &Value) -> Result<NoteKey, String> {
    let name = str_of(op, "key")?;
    NoteKey::from_name(name).ok_or_else(|| format!("unknown key {name}"))
}

fn labels_of(req: &Value) -> Vec<String> {
    req["labels"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Applies one edit request `{ text, labels, op }` and reports `{ ok, text }` or `{ ok, reason }`.
///
/// # Errors
/// A malformed request (not an edit refusal, which is reported inside the `Ok` value).
pub fn edit_report(req: &Value) -> Result<Value, String> {
    let op = &req["op"];
    let text = req["text"].as_str().unwrap_or("");
    let labels = labels_of(req);
    let index = op["index"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok())
        .unwrap_or(0);
    let result = match str_of(op, "op")? {
        "toggleCheckbox" => toggle_note_checkbox(
            text,
            index,
            op["at"].as_str(),
            &labels,
            op["doneAt"].as_str(),
        ),
        "resolveLabel" => resolve_note_label(text, &labels, index, op["at"].as_str()),
        "unresolveLabel" => unresolve_note_label(text, &labels, index),
        name @ ("setDue" | "setStart") => {
            let line = op["line"]
                .as_u64()
                .and_then(|i| usize::try_from(i).ok())
                .unwrap_or(0);
            let kind = if name == "setDue" {
                DateKind::Due
            } else {
                DateKind::Start
            };
            set_note_line_date(text, line, kind, op["time"].as_str(), &labels)
        }
        "renameLabel" => {
            rename_note_label(text, str_of(op, "from")?, str_of(op, "to")?).map(|r| r.text)
        }
        "create" => {
            let mut patch = Patch::new();
            for (k, v) in op["meta"].as_object().ok_or("missing meta")? {
                let key = NoteKey::from_name(k).ok_or_else(|| format!("unknown key {k}"))?;
                patch.put(key, meta_value(v)?);
            }
            create_note_text(&patch, str_of(op, "body")?)
        }
        "adopt" => adopt_note(
            text,
            str_of(op, "id")?,
            str_of(op, "created")?,
            str_of(op, "updated")?,
        ),
        "set" => set_metadata_value(
            text,
            key_of(op)?,
            meta_value(&op["value"])?,
            EditOptions::default(),
        ),
        "remove" => remove_metadata_key(text, key_of(op)?, EditOptions::default()),
        other => return Err(format!("unknown op {other}")),
    };
    Ok(match result {
        Ok(t) => json!({"ok": true, "text": t}),
        Err(e) => json!({"ok": false, "reason": e.reason.as_str()}),
    })
}

/// The `.postapad/labels.json` report of `{ text, write? }` (see `labelsReport` in
/// `scripts/lib/debug-json.mjs`): how the file reads and what each write list produces.
fn labels_report(req: &Value) -> Result<Value, String> {
    let text = str_of(req, "text")?;
    let parsed = parse_labels_file(text);
    let mut out = Map::new();
    let entries = match &parsed {
        LabelsFileParse::Invalid { error, .. } => {
            out.insert("status".into(), json!("invalid"));
            out.insert("error".into(), json!(error.code()));
            Vec::new()
        }
        LabelsFileParse::Ok {
            status, entries, ..
        } => {
            let name = match status {
                postapad_core::vault::LabelsFileStatus::Valid => "valid",
                postapad_core::vault::LabelsFileStatus::UnsupportedVersion => "unsupported-version",
            };
            out.insert("status".into(), json!(name));
            out.insert(
                "entries".into(),
                entries
                    .iter()
                    .map(|e| json!({"name": e.name, "color": e.color, "slot": e.slot, "usable": e.usable}))
                    .collect(),
            );
            out.insert(
                "resolved".into(),
                resolve_labels(entries)
                    .iter()
                    .map(|l| json!({"name": l.name, "color": l.color, "slot": l.slot, "index": l.index}))
                    .collect(),
            );
            entries.clone()
        }
    };
    let mut writes = Vec::new();
    for list in req["write"].as_array().map_or(&[][..], Vec::as_slice) {
        let mut labels = Vec::new();
        for l in list.as_array().ok_or("write list must be an array")? {
            let from = l["from"].as_u64().and_then(|f| usize::try_from(f).ok());
            labels.push(if l["keep"].as_bool() == Some(true) {
                let e = from.and_then(|f| entries.get(f));
                LabelsFileLabel {
                    name: e.map_or("x".to_string(), |e| e.name.clone()),
                    color: e.and_then(|e| e.color.clone()),
                    slot: e.and_then(|e| e.slot),
                    from,
                }
            } else {
                LabelsFileLabel {
                    name: str_of(l, "name")?.to_string(),
                    color: l["color"].as_str().map(str::to_string),
                    slot: l["slot"].as_u64().and_then(|s| u8::try_from(s).ok()),
                    from,
                }
            });
        }
        writes.push(match write_labels_file(Some(text), &labels) {
            Ok(t) => json!({"ok": true, "text": t}),
            Err(e) => json!({"ok": false, "reason": e.code()}),
        });
    }
    out.insert("writes".into(), Value::Array(writes));
    Ok(Value::Object(out))
}

/// The file name report of `{ title, max, strategy, id, created, name, existing, own }` (see
/// `nameReport` in `scripts/lib/debug-json.mjs`): the byte cut of `title` at `max` bytes, its
/// sanitized stem and collision key, the file name for `strategy`, and `name` after collision
/// resolution against `existing`.
fn name_report(req: &Value) -> Result<Value, String> {
    let title = str_of(req, "title")?;
    let max = req["max"]
        .as_u64()
        .and_then(|m| usize::try_from(m).ok())
        .ok_or("missing max")?;
    let strategy = FilenameStrategy::from_name(str_of(req, "strategy")?).ok_or("bad strategy")?;
    let existing: Vec<&str> = req["existing"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let file = file_name_for(
        &FileNameSource {
            title,
            id: str_of(req, "id")?,
            created: req["created"].as_str(),
            modified_date: None,
        },
        strategy,
    );
    Ok(json!({
        "cut": cut_to_bytes(title, max),
        "stem": sanitize_title(title),
        "key": collision_key(title),
        "file": file,
        "resolved": resolve_collision(str_of(req, "name")?, &existing, req["own"].as_str()),
    }))
}

/// Link writing report for `{ id, text, anchor, table, title, quoted, eol, url, embedName }`.
fn link_report(req: &Value) -> Value {
    let id = req["id"].as_str().unwrap_or("");
    let opts = FormatNoteLinkOptions {
        text: req["text"].as_str(),
        anchor: req["anchor"].as_str(),
        table: req["table"].as_bool() == Some(true),
    };
    json!({
        "link": format_note_link(id, &opts),
        "quote": format_quote(
            id,
            req["title"].as_str(),
            req["quoted"].as_str().unwrap_or(""),
            req["eol"].as_str().unwrap_or("
    "),
        ),
        "openable": is_openable_url(req["url"].as_str().unwrap_or("")),
        "embed": format_embed(req["embedName"].as_str().unwrap_or("")),
    })
}

/// Backlink index report for `{ notes: [{ key, id, title, trashed, body }], targets }` (the shape of
/// `backlinksReport` in `scripts/lib/debug-json.mjs`).
fn backlinks_report(req: &Value) -> Result<Value, String> {
    let notes = req["notes"].as_array().ok_or("missing notes")?;
    let mut ix = BacklinkIndex::new();
    let mut offsets = std::collections::HashMap::new();
    for n in notes {
        let body = str_of(n, "body")?;
        let key = str_of(n, "key")?.to_string();
        offsets.insert(key.clone(), U16Offsets::new(body));
        let scan = find_links(body);
        ix.update(LinkSource {
            key,
            id: n["id"].as_str().map(str::to_string),
            title: str_of(n, "title")?.to_string(),
            trashed: n["trashed"].as_bool() == Some(true),
            links: scan.notes,
            embeds: scan.note_embeds,
        });
    }
    let pos = |source: &str, from: usize| json!({"source": source, "from": offsets.get(source).map_or(-1, |u| u.at(from))});
    let mut resolve = Vec::new();
    for t in req["targets"].as_array().ok_or("missing targets")? {
        let target = if t["kind"] == "id" {
            NoteLinkTarget::Id(str_of(t, "id")?.to_string())
        } else {
            NoteLinkTarget::Title(str_of(t, "title")?.to_string())
        };
        let r = ix.resolve(&target);
        resolve.push(json!({"state": r.state.as_str(), "keys": r.keys}));
    }
    let backlinks: Vec<Value> = notes
        .iter()
        .map(|n| {
            let key = n["key"].as_str().unwrap_or("");
            Value::Array(
                ix.backlinks(key)
                    .iter()
                    .map(|b| pos(&b.source, b.link.from))
                    .collect(),
            )
        })
        .collect();
    let broken: Vec<Value> = ix
        .broken()
        .iter()
        .map(|b| {
            let mut v = pos(&b.source, b.link.from);
            v["state"] = json!(b.state.as_str());
            v
        })
        .collect();
    Ok(json!({"size": ix.len(), "resolve": resolve, "backlinks": backlinks, "broken": broken}))
}

/// Flattening report for `{ notes: [{ key, id, trashed, code, body }], root }` (the shape of
/// `flattenReport` in `scripts/lib/debug-json.mjs`): the flattened text, the number of expanded
/// embeds and the reasons of the embeds that stayed links.
fn flatten_report(req: &Value) -> Result<Value, String> {
    let notes = req["notes"].as_array().ok_or("missing notes")?;
    let vault = FlattenVault::new(notes.iter().map(|n| {
        let language = n["code"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        FlattenNote {
            key: n["key"].as_str().unwrap_or("").to_string(),
            id: n["id"].as_str().map(str::to_string),
            trashed: n["trashed"].as_bool() == Some(true),
            code: n["code"].as_bool() == Some(true) || language.is_some(),
            language,
            body: n["body"].as_str().unwrap_or("").to_string(),
        }
    }));
    let r = flatten_note(str_of(req, "root")?, &vault);
    let skipped: Vec<Value> = r
        .skipped
        .iter()
        .map(|s| json!({"note": s.note, "reason": s.reason.as_str()}))
        .collect();
    Ok(json!({"text": r.text, "expanded": r.expanded, "skipped": skipped}))
}

/// One batch request: `{ "cmd": "parse", "text", "labels" }`, `{ "cmd": "edit", ... }`,
/// `{ "cmd": "labels", "text", "write" }`, `{ "cmd": "name", ... }` or `{ "cmd": "link", ... }`.
fn run_request(req: &Value) -> Result<Value, String> {
    match str_of(req, "cmd")? {
        "parse" => Ok(parse_report(str_of(req, "text")?, &labels_of(req))),
        "edit" => edit_report(req),
        "labels" => labels_report(req),
        "name" => name_report(req),
        "link" => Ok(link_report(req)),
        "backlinks" => backlinks_report(req),
        "flatten" => flatten_report(req),
        other => Err(format!("unknown cmd {other}")),
    }
}

/// Runs one request, turning an error or a panic into `{ "error": ... }` so one bad case cannot
/// end a batch.
fn run_guarded(line: &str) -> Value {
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let req: Value = serde_json::from_str(line).map_err(|e| format!("bad json: {e}"))?;
        run_request(&req)
    }));
    match outcome {
        Ok(Ok(v)) => v,
        Ok(Err(msg)) => json!({"error": msg}),
        Err(_) => json!({"error": "panic"}),
    }
}

/// `postapad debug batch`: newline-delimited requests on stdin, one response line each.
///
/// # Errors
/// I/O errors on stdin/stdout.
pub fn batch(input: impl BufRead, mut out: impl Write) -> std::io::Result<()> {
    std::panic::set_hook(Box::new(|_| {}));
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        writeln!(out, "{}", run_guarded(&line))?;
    }
    out.flush()
}

/// Serializes a value as one compact JSON line.
#[must_use]
pub fn to_line(v: &Value) -> String {
    v.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_report_shape() {
        let r = parse_report(
            "\u{feff}---\r\ntitle: 한글\r\n---\r\n- [x] a 😀 [idea]\r\n",
            &["idea".to_string()],
        );
        assert_eq!(r["bom"], true);
        assert_eq!(r["lineEnding"], "crlf");
        assert_eq!(r["known"]["title"], "한글");
        assert_eq!(r["roundTrip"], true);
        assert_eq!(r["checkboxes"][0]["checked"], true);
        // "- [x] a " is 8 units, the emoji is 2, then a space: `[` of the label at 11.
        assert_eq!(r["labels"][0]["from"], 11);
        assert_eq!(r["segments"]["bom"], 1);
    }

    #[test]
    fn edit_toggle_and_refusal() {
        let req = json!({"cmd":"edit","text":"- [ ] a\n","labels":[],"op":{"op":"toggleCheckbox","index":0}});
        assert_eq!(
            run_request(&req).unwrap(),
            json!({"ok":true,"text":"- [x] a\n"})
        );
        let req = json!({"cmd":"edit","text":"---\nid: [\n---\n","labels":[],"op":{"op":"set","key":"pinned","value":true}});
        assert_eq!(run_request(&req).unwrap()["ok"], false);
    }

    /// Object keys of a printed line, recursively, in printed order.
    fn keys_in_order(v: &Value, out: &mut Vec<Vec<String>>) {
        match v {
            Value::Object(m) => {
                out.push(m.keys().cloned().collect());
                m.values().for_each(|x| keys_in_order(x, out));
            }
            Value::Array(a) => a.iter().for_each(|x| keys_in_order(x, out)),
            _ => {}
        }
    }

    #[test]
    fn printed_keys_are_sorted() {
        // The JSON lines are compared byte for byte with the TS side, which sorts keys. This
        // breaks if serde_json's `preserve_order` feature is ever enabled in the workspace.
        let reqs = [
            json!({"cmd":"parse","text":"---\ntitle: x\nid: y\n---\n- [ ] [a]\n","labels":["a"]}),
            json!({"cmd":"labels","text":"{\"version\":1,\"labels\":[{\"name\":\"a\"}]}","write":[[]]}),
            json!({"cmd":"name","title":"a","max":100,"strategy":"title","id":"x","name":"a.md"}),
        ];
        for req in reqs {
            let line = to_line(&run_request(&req).unwrap());
            let mut objects = Vec::new();
            keys_in_order(&serde_json::from_str(&line).unwrap(), &mut objects);
            for keys in objects {
                let mut sorted = keys.clone();
                sorted.sort();
                assert_eq!(keys, sorted, "{line}");
            }
        }
    }

    #[test]
    fn name_report_shape() {
        let req = json!({
            "cmd": "name", "title": "con: a/b", "max": 4, "strategy": "date-title",
            "id": "01JFD3Q8ZK7W2N5V9XGMRT4B6C", "created": "2026-12-05T10:00:00+09:00",
            "name": "Plan.md", "existing": ["plan.MD", "Plan (2).md"],
        });
        assert_eq!(
            run_request(&req).unwrap(),
            json!({
                "cut": "con:",
                "stem": "con- a-b",
                "key": "con: a/b",
                "file": "2026-12-05 con- a-b.md",
                "resolved": "Plan (3).md",
            })
        );
    }

    #[test]
    fn utf16_offsets() {
        let u = U16Offsets::new("a한😀b");
        assert_eq!(
            [0, 1, 2, 4, 5, 8, 9].map(|b| u.at(b)),
            [0, 1, -1, 2, -1, 4, 5]
        );
        assert_eq!(u.at(10), -1);
    }

    #[test]
    fn batch_survives_bad_lines() {
        let input = b"{\"cmd\":\"nope\"}\nnot json\n{\"cmd\":\"parse\",\"text\":\"\"}\n";
        let mut out = Vec::new();
        batch(&input[..], &mut out).unwrap();
        let lines: Vec<&str> = std::str::from_utf8(&out).unwrap().lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("error") && lines[1].contains("error"));
        assert!(lines[2].contains("\"roundTrip\":true"));
    }
}
