//! `postapad debug ...`: canonical JSON views of the note core, used by the differential fuzz job
//! (`scripts/diff-fuzz.mjs`) to compare this implementation with the TypeScript core.
//!
//! The JSON is compact with object keys in sorted order, offsets are UTF-16 code units (the unit
//! of the corpus and of the editor), and absent optional values are omitted. `scripts/lib/
//! debug-json.mjs` produces the same shape from the TypeScript core.

use std::io::{BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};

use postapad_core::content::{
    display_title, find_checkboxes, find_label_matches, resolve_note_label, toggle_note_checkbox,
    unresolve_note_label,
};
use postapad_core::format::{
    CodeMode, EditOptions, FrontmatterEntry, MetaValue, NoteKey, Patch, adopt_note,
    create_note_text, parse_note, remove_metadata_key, serialize_note, set_metadata_value,
};
use postapad_core::utf16_len;
use postapad_core::vault::{
    LabelsFileLabel, LabelsFileParse, parse_labels_file, resolve_labels, write_labels_file,
};
use serde_json::{Map, Value, json};

/// UTF-16 offset of byte offset `byte` in `text`; `-1` when it is not a character boundary.
fn u16_at(text: &str, byte: usize) -> i64 {
    text.get(..byte)
        .map_or(-1, |p| i64::try_from(utf16_len(p)).unwrap_or(-1))
}

fn eol_name(eol: &str) -> &'static str {
    match eol {
        "\n" => "lf",
        "\r\n" => "crlf",
        "\r" => "cr",
        _ => "other",
    }
}

fn entry_json(text: &str, e: &FrontmatterEntry) -> Value {
    json!({
        "key": e.key,
        "keyRaw": e.key_raw,
        "lineCount": e.line_count,
        "from": u16_at(text, e.from),
        "to": u16_at(text, e.to),
        "eol": eol_name(e.eol),
    })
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
    put("source", k.source.as_ref().map(|s| json!(s)));
    put("postapad", k.postapad.map(|v| json!(v)));

    let labels_json: Vec<Value> = find_label_matches(&src.body, labels)
        .iter()
        .map(|l| {
            let mut o = json!({
                "name": l.name,
                "resolved": l.resolved,
                "from": u16_at(&src.body, l.from),
                "to": u16_at(&src.body, l.to),
            });
            if let Some((a, b)) = l.wrap {
                o["wrap"] = json!({"from": u16_at(&src.body, a), "to": u16_at(&src.body, b)});
            }
            o
        })
        .collect();
    let boxes: Vec<Value> = find_checkboxes(&src.body)
        .iter()
        .map(|c| {
            json!({
                "line": c.line,
                "from": u16_at(&src.body, c.from),
                "offset": u16_at(&src.body, c.offset),
                "checked": c.checked,
                "text": c.text,
            })
        })
        .collect();
    let invalid: Vec<&str> = note
        .metadata
        .invalid_keys
        .iter()
        .map(|k| k.as_str())
        .collect();
    let entries: Vec<Value> = note.entries.iter().map(|e| entry_json(text, e)).collect();

    json!({
        "bom": !src.bom.is_empty(),
        "checkboxes": boxes,
        "displayTitle": display_title(&note),
        "entries": entries,
        "finalNewline": note.final_newline,
        "frontmatter": note.metadata.state.as_str(),
        "id": note.id,
        "invalidKeys": invalid,
        "known": known,
        "labels": labels_json,
        "lineEnding": eol_name(note.line_ending),
        "readOnly": note.read_only.map(|r| r.as_str()),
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
        "toggleCheckbox" => toggle_note_checkbox(text, index),
        "resolveLabel" => resolve_note_label(text, &labels, index),
        "unresolveLabel" => unresolve_note_label(text, &labels, index),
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

/// One batch request: `{ "cmd": "parse", "text", "labels" }`, `{ "cmd": "edit", ... }` or
/// `{ "cmd": "labels", "text", "write" }`.
fn run_request(req: &Value) -> Result<Value, String> {
    match str_of(req, "cmd")? {
        "parse" => Ok(parse_report(str_of(req, "text")?, &labels_of(req))),
        "edit" => edit_report(req),
        "labels" => labels_report(req),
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
