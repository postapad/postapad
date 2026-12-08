//! Golden corpus for plugin items and guarded item operations (`fixtures/plugin-ops/cases.json`,
//! contract in `fixtures/plugin-ops/README.md`). The TS twin runs the same cases.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use postapad_core::content::item_ops::{
    ApplyItemOpsOptions, ApplyItemOpsResult, ItemOp, NoteItem, NoteKeyValue, apply_item_ops,
    item_fingerprint, note_items, note_key_values,
};
use postapad_core::format::lines::split_lines;
use postapad_core::format::parse::parse_note;
use serde_json::{Map, Value};

fn corpus() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/plugin-ops/cases.json");
    serde_json::from_slice(&fs::read(path).expect("read plugin-ops corpus")).expect("corpus JSON")
}

fn s(v: &Value, key: &str) -> String {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} is not a string"))
        .to_string()
}

fn n(v: &Value) -> usize {
    usize::try_from(v.as_u64().expect("an index")).expect("index fits")
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .expect("a list")
        .iter()
        .map(|x| x.as_str().expect("a string").to_string())
        .collect()
}

fn body_line(text: &str, line: usize) -> String {
    let note = parse_note(text);
    split_lines(&note.source.body)
        .get(line)
        .map(|l| l.text.to_string())
        .unwrap_or_default()
}

/// The item as the corpus states it: everything but `fp` and `noteId`.
fn item_json(i: &NoteItem) -> Value {
    let mut m = Map::new();
    m.insert("line".into(), Value::from(i.line));
    m.insert("kind".into(), Value::from(i.kind.as_str()));
    m.insert("text".into(), Value::from(i.text.clone()));
    if let Some(c) = i.checked {
        m.insert("checked".into(), Value::from(c));
    }
    let labels: Vec<Value> = i
        .labels
        .iter()
        .map(|l| serde_json::json!({ "name": l.name, "resolved": l.resolved }))
        .collect();
    m.insert("labels".into(), Value::from(labels));
    m.insert(
        "start".into(),
        i.start.clone().map_or(Value::Null, Value::from),
    );
    m.insert("due".into(), i.due.clone().map_or(Value::Null, Value::from));
    Value::Object(m)
}

#[allow(
    clippy::option_option,
    reason = "absent (keep), null (clear) or a date, as `ItemOp::SetDates` has it"
)]
fn date_field(op: &Value, key: &str) -> Option<Option<String>> {
    op.get(key).map(|v| v.as_str().map(str::to_string))
}

fn key_value(v: &Value) -> NoteKeyValue {
    match v {
        Value::Null => NoteKeyValue::Null,
        Value::Bool(b) => NoteKeyValue::Bool(*b),
        Value::Number(x) => NoteKeyValue::Num(x.as_f64().expect("a number")),
        Value::String(x) => NoteKeyValue::Str(x.clone()),
        Value::Array(_) => NoteKeyValue::List(strings(v)),
        Value::Object(_) => panic!("object values are not ops"),
    }
}

/// Turns a corpus op (lines instead of fingerprints) into an op.
fn to_op(note_id: &str, text: &str, op: &Value) -> ItemOp {
    let fp = if let Some(stale) = op.get("staleLine") {
        item_fingerprint(note_id, n(&stale["line"]), &s(stale, "text"))
    } else if let Some(line) = op.get("line") {
        let line = n(line);
        item_fingerprint(note_id, line, &body_line(text, line))
    } else {
        String::new()
    };
    match s(op, "op").as_str() {
        "toggle" => ItemOp::Toggle { fp },
        "resolve" => ItemOp::Resolve {
            fp,
            label: s(op, "label"),
        },
        "unresolve" => ItemOp::Unresolve {
            fp,
            label: s(op, "label"),
        },
        "replaceLabel" => ItemOp::ReplaceLabel {
            fp,
            from: s(op, "from"),
            to: s(op, "to"),
        },
        "setDates" => ItemOp::SetDates {
            target: op
                .get("target")
                .and_then(Value::as_str)
                .map_or(fp, str::to_string),
            start: date_field(op, "start"),
            due: date_field(op, "due"),
        },
        "setNoteKeys" => ItemOp::SetNoteKeys {
            keys: op["keys"]
                .as_object()
                .expect("keys")
                .iter()
                .map(|(k, v)| (k.clone(), key_value(v)))
                .collect::<BTreeMap<_, _>>(),
        },
        "appendItem" => ItemOp::AppendItem {
            text: s(op, "text"),
        },
        other => panic!("unknown op {other}"),
    }
}

#[test]
fn plugin_ops_corpus() {
    let corpus = corpus();
    let note_id = s(&corpus, "noteId");
    let mut failures: Vec<String> = Vec::new();
    let mut count = 0;

    for c in corpus["fingerprints"].as_array().expect("fingerprints") {
        count += 1;
        let got = item_fingerprint(&note_id, n(&c["line"]), &s(c, "text"));
        if got != s(c, "fp") {
            failures.push(format!("fingerprints/{}: got {got}", s(c, "id")));
        }
    }

    for c in corpus["items"].as_array().expect("items") {
        count += 1;
        let text = s(c, "text");
        let got = note_items(&note_id, &text, &strings(&c["labelSet"]));
        let json: Vec<Value> = got.iter().map(item_json).collect();
        if Value::from(json.clone()) != c["items"] {
            failures.push(format!("items/{}: got {}", s(c, "id"), Value::from(json)));
            continue;
        }
        for i in &got {
            let want = item_fingerprint(&note_id, i.line, &body_line(&text, i.line));
            if i.fp != want || i.note_id != note_id {
                failures.push(format!(
                    "items/{}: fingerprint of line {}",
                    s(c, "id"),
                    i.line
                ));
            }
        }
    }

    for c in corpus["apply"].as_array().expect("apply") {
        count += 1;
        let text = s(c, "text");
        let ops: Vec<ItemOp> = c["ops"]
            .as_array()
            .expect("ops")
            .iter()
            .map(|o| to_op(&note_id, &text, o))
            .collect();
        let label_set = strings(&c["labelSet"]);
        let at = c.get("at").and_then(Value::as_str);
        let options = ApplyItemOpsOptions {
            note_id: &note_id,
            label_set: &label_set,
            at,
        };
        let got = apply_item_ops(&text, &ops, &options);
        let want = if let Some(out) = c.get("output") {
            ApplyItemOpsResult::Ok(out.as_str().expect("output").to_string())
        } else {
            let status = s(c, "status");
            let got_status = match &got {
                ApplyItemOpsResult::Refused { status, .. } => status.as_str(),
                ApplyItemOpsResult::Ok(_) => "ok",
            };
            if got_status != status {
                failures.push(format!("apply/{}: got {got:?}", s(c, "id")));
                continue;
            }
            match &got {
                ApplyItemOpsResult::Refused { status, .. } => ApplyItemOpsResult::Refused {
                    status: *status,
                    reason: s(c, "reason"),
                    op: c.get("op").map(n),
                },
                ApplyItemOpsResult::Ok(_) => unreachable!("status checked above"),
            }
        };
        if got != want {
            failures.push(format!("apply/{}: got {got:?}", s(c, "id")));
        }
    }

    for c in corpus["keys"].as_array().expect("keys") {
        count += 1;
        let got: Map<String, Value> = note_key_values(&parse_note(&s(c, "text")))
            .into_iter()
            .map(|(k, v)| {
                let v = match v {
                    NoteKeyValue::Str(x) => Value::from(x),
                    NoteKeyValue::Bool(x) => Value::from(x),
                    // Whole numbers print as integers in the corpus.
                    #[allow(
                        clippy::cast_possible_truncation,
                        reason = "checked to be whole and safe"
                    )]
                    NoteKeyValue::Num(x) if x.fract() == 0.0 => Value::from(x as i64),
                    NoteKeyValue::Num(x) => Value::from(x),
                    NoteKeyValue::Null | NoteKeyValue::List(_) => panic!("not a scalar"),
                };
                (k, v)
            })
            .collect();
        if Value::Object(got.clone()) != c["keys"] {
            failures.push(format!("keys/{}: got {}", s(c, "id"), Value::Object(got)));
        }
    }

    assert!(count > 0, "the corpus is empty");
    assert!(
        failures.is_empty(),
        "{} of {count} plugin-ops cases failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
