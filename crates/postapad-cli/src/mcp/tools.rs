//! MCP tools and resources over the [`Index`]. Every tool is read-only.

use std::collections::BTreeMap;

use postapad_core::content::scan::scan_body;
use postapad_core::content::{display_title, markdown_body, strip_inline_markup};
use postapad_core::format::{is_ulid, parse_note};
use postapad_core::links::top_level_blocks;
use postapad_vault::ListedNote;
use serde_json::{Map, Value, json};

use super::index::Index;
use super::{RpcError, code};

const NOTE_URI: &str = "postapad://note/";
const SKILL_URI: &str = "postapad://skill/";
/// Resources per `resources/list` page.
const PAGE: usize = 200;
/// Largest skill file read.
const MAX_SKILL_BYTES: usize = 256 * 1024;
/// Longest context line returned.
const MAX_CONTEXT_CHARS: usize = 240;

type ToolResult = Result<Vec<Value>, String>;

fn ro_tool(name: &str, title: &str, description: &str, schema: &Value) -> Value {
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": schema,
        "annotations": { "readOnlyHint": true, "openWorldHint": false, "idempotentHint": true }
    })
}

fn id_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "Note id (26-character ULID from the note's frontmatter)." }
        },
        "required": ["id"],
        "additionalProperties": false
    })
}

/// The `tools/list` entries.
#[must_use]
pub fn definitions() -> Vec<Value> {
    vec![
        ro_tool(
            "search_notes",
            "Search notes",
            "Full-text search over note titles and text (case-insensitive). Every word must occur; \
             put a phrase in double quotes. Returns ids, titles, paths and a matching line, best \
             matches first.",
            &json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Words to find; \"quoted phrase\" for an exact phrase." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        ),
        ro_tool(
            "read_note",
            "Read a note",
            "Returns a note's metadata (as JSON) and its full Markdown text, frontmatter included.",
            &id_schema(),
        ),
        ro_tool(
            "list_notes",
            "List notes",
            "Lists notes (id, title, path, folder, last modified), optionally filtered by a text \
             that the title or path contains and by folder. Paged with limit and offset.",
            &json!({
                "type": "object",
                "properties": {
                    "filter": { "type": "string", "description": "Case-insensitive text the title or path must contain." },
                    "folder": { "type": "string", "description": "Only notes in this folder (vault-relative, '/' separated) or its subfolders." },
                    "sort": { "type": "string", "enum": ["path", "modified"], "default": "path" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "default": 100 },
                    "offset": { "type": "integer", "minimum": 0, "default": 0 }
                },
                "additionalProperties": false
            }),
        ),
        ro_tool(
            "list_labels",
            "List labels",
            "Lists the vault's labels (name, color) with how many notes use each and how many \
             occurrences are open or resolved. A label is written [name] in a note; ~~[name]~~ \
             is resolved.",
            &json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        ),
        ro_tool(
            "notes_with_label",
            "Notes with a label",
            "Lists the notes that use a label, with the number of open and resolved occurrences \
             in each.",
            &json!({
                "type": "object",
                "properties": {
                    "label": { "type": "string", "description": "Label name as listed by list_labels." },
                    "state": { "type": "string", "enum": ["any", "open", "resolved"], "default": "any" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "default": 100 }
                },
                "required": ["label"],
                "additionalProperties": false
            }),
        ),
        ro_tool(
            "backlinks",
            "Backlinks",
            "Lists the notes that link to or embed a note ([[id|text]], [[Title]], ![[id]]), \
             with the line of each link.",
            &id_schema(),
        ),
        ro_tool(
            "outline",
            "Outline",
            "Returns a note's headings (level, text, line number) in order.",
            &id_schema(),
        ),
    ]
}

fn tool_error(message: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": message }], "isError": true })
}

fn text(v: &Value) -> Value {
    json!({ "type": "text", "text": v.to_string() })
}

/// `tools/call`.
pub fn call(index: &mut Index, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::new(code::INVALID_PARAMS, "tools/call needs a tool name."))?;
    let empty = Map::new();
    let args = match params.get("arguments") {
        None | Some(Value::Null) => &empty,
        Some(Value::Object(a)) => a,
        Some(_) => return Ok(tool_error("arguments must be an object.")),
    };
    let run: fn(&mut Index, &Map<String, Value>) -> ToolResult = match name {
        "search_notes" => search_notes,
        "read_note" => read_note,
        "list_notes" => list_notes,
        "list_labels" => list_labels,
        "notes_with_label" => notes_with_label,
        "backlinks" => backlinks,
        "outline" => outline,
        _ => {
            return Err(RpcError::new(
                code::INVALID_PARAMS,
                format!("Unknown tool: {name}"),
            ));
        }
    };
    if let Err(e) = index.fresh() {
        return Ok(tool_error(&e));
    }
    Ok(match run(index, args) {
        Ok(content) => json!({ "content": content }),
        Err(e) => tool_error(&e),
    })
}

// ---- argument helpers ----

fn arg_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(format!("{key} must be a string.")),
    }
}

fn arg_usize(
    args: &Map<String, Value>,
    key: &str,
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => v
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| (min..=max).contains(n))
            .ok_or_else(|| format!("{key} must be an integer from {min} to {max}.")),
    }
}

/// A note id from user input: a ULID in any case, or a `postapad://note/<id>` URI.
fn parse_id(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    let s = s.strip_prefix(NOTE_URI).unwrap_or(s);
    if is_ulid(s) {
        Ok(s.to_ascii_uppercase())
    } else {
        Err("Not a note id: ids are 26-character ULIDs (see list_notes or search_notes).".into())
    }
}

fn arg_id(index: &mut Index, args: &Map<String, Value>) -> Result<String, String> {
    let id = parse_id(arg_str(args, "id")?.ok_or("id is required.")?)?;
    if index.note(&id).is_none() {
        // A note created since the last scan: look once more before answering.
        index.refresh_now()?;
    }
    if index.note(&id).is_none() {
        return Err(format!(
            "No note with id {id} (it may be in the trash or not exist)."
        ));
    }
    Ok(id)
}

// ---- output helpers ----

/// `YYYY-MM-DDTHH:MM:SSZ` for milliseconds since 1970 (UTC).
fn iso_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn note_json(n: &ListedNote) -> Value {
    json!({
        "id": n.summary.id,
        "title": n.display_title,
        "path": n.summary.path,
        "folder": n.summary.group,
        "modified": iso_utc(n.summary.modified_at),
    })
}

fn clip(line: &str, max: usize) -> String {
    let t = line.trim();
    if t.chars().count() <= max {
        t.to_string()
    } else {
        let mut s: String = t.chars().take(max).collect();
        s.push('…');
        s
    }
}

/// 1-based line of byte offset `at` in `text`.
fn line_of(text: &str, at: usize) -> usize {
    text.as_bytes()[..at.min(text.len())]
        .split(|b| *b == b'\n')
        .count()
}

// ---- tools ----

/// Splits a query into lower-case terms; `"..."` keeps a phrase together.
fn query_terms(query: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (i, part) in query.split('"').enumerate() {
        if i % 2 == 1 {
            let p = part.trim();
            if !p.is_empty() {
                out.push(p.to_lowercase());
            }
        } else {
            out.extend(part.split_whitespace().map(str::to_lowercase));
        }
    }
    out
}

/// The first line of `text` containing `term` (lower case): its 1-based number and an excerpt
/// around the match.
fn snippet(text: &str, term: &str) -> Option<(usize, String)> {
    for (i, line) in text.lines().enumerate() {
        let lc = line.to_lowercase();
        let Some(pos) = lc.find(term) else { continue };
        let chars: Vec<char> = line.chars().collect();
        let at = lc[..pos].chars().count().min(chars.len());
        let start = at.saturating_sub(80);
        let end = (at + term.chars().count() + 120).min(chars.len());
        let mut s: String = chars[start..end].iter().collect();
        s = s.trim().to_string();
        if start > 0 {
            s.insert(0, '…');
        }
        if end < chars.len() {
            s.push('…');
        }
        return Some((i + 1, s));
    }
    None
}

struct Hit {
    score: usize,
    modified: i64,
    /// Position in the note list.
    pos: usize,
    snip: Option<(usize, String)>,
}

fn search_notes(index: &mut Index, args: &Map<String, Value>) -> ToolResult {
    let query = arg_str(args, "query")?.ok_or("query is required.")?;
    let limit = arg_usize(args, "limit", 20, 1, 100)?;
    let terms = query_terms(query);
    if terms.is_empty() {
        return Err("query is empty.".into());
    }
    index.derive_all();
    let ids: Vec<String> = index.notes().iter().map(|n| n.summary.id.clone()).collect();
    let mut hits: Vec<Hit> = Vec::new();
    for (pos, id) in ids.iter().enumerate() {
        let Some(title) = index.derived(id).map(|d| d.title.to_lowercase()) else {
            continue;
        };
        let Some(body) = index.text(id) else { continue };
        let lc = body.to_lowercase();
        let mut score = 0;
        let mut all = true;
        for t in &terms {
            let in_title = title.contains(t.as_str());
            let count = lc.matches(t.as_str()).count();
            if !in_title && count == 0 {
                all = false;
                break;
            }
            score += if in_title { 10 } else { 0 } + count.min(20);
        }
        if !all {
            continue;
        }
        let modified = index.notes()[pos].summary.modified_at;
        let snip = terms.iter().find_map(|t| snippet(&body, t));
        hits.push(Hit {
            score,
            modified,
            pos,
            snip,
        });
    }
    let total = hits.len();
    hits.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then(b.modified.cmp(&a.modified))
            .then(a.pos.cmp(&b.pos))
    });
    let results: Vec<Value> = hits
        .into_iter()
        .take(limit)
        .map(|h| {
            let mut v = note_json(&index.notes()[h.pos]);
            v["score"] = json!(h.score);
            if let Some((line, s)) = h.snip {
                v["line"] = json!(line);
                v["snippet"] = json!(s);
            }
            v
        })
        .collect();
    Ok(vec![text(&json!({
        "query": query,
        "total": total,
        "results": results,
    }))])
}

fn read_note(index: &mut Index, args: &Map<String, Value>) -> ToolResult {
    let id = arg_id(index, args)?;
    let record = index
        .read(&id)
        .ok_or_else(|| format!("The note {id} cannot be read."))?;
    let parsed = parse_note(&record.text);
    let meta = json!({
        "id": record.summary.id,
        "title": display_title(&parsed),
        "path": record.summary.path,
        "folder": record.summary.group,
        "modified": iso_utc(record.summary.modified_at),
        "size": record.summary.size,
    });
    Ok(vec![
        text(&meta),
        json!({ "type": "text", "text": record.text }),
    ])
}

fn in_folder(group: &str, folder: &str) -> bool {
    group == folder
        || (group.len() > folder.len()
            && group.starts_with(folder)
            && group.as_bytes()[folder.len()] == b'/')
}

fn list_notes(index: &mut Index, args: &Map<String, Value>) -> ToolResult {
    let filter = arg_str(args, "filter")?.map(str::to_lowercase);
    let folder = arg_str(args, "folder")?.map(|f| f.trim_matches('/').to_string());
    let sort = arg_str(args, "sort")?.unwrap_or("path");
    if sort != "path" && sort != "modified" {
        return Err("sort must be \"path\" or \"modified\".".into());
    }
    let limit = arg_usize(args, "limit", 100, 1, 1000)?;
    let offset = arg_usize(args, "offset", 0, 0, usize::MAX)?;
    let mut picked: Vec<&ListedNote> = index
        .notes()
        .iter()
        .filter(|n| {
            folder
                .as_deref()
                .is_none_or(|f| f.is_empty() || in_folder(&n.summary.group, f))
        })
        .filter(|n| {
            filter.as_deref().is_none_or(|f| {
                n.display_title.to_lowercase().contains(f)
                    || n.summary.path.to_lowercase().contains(f)
            })
        })
        .collect();
    if sort == "modified" {
        picked.sort_by(|a, b| b.summary.modified_at.cmp(&a.summary.modified_at));
    }
    let total = picked.len();
    let page: Vec<Value> = picked
        .iter()
        .skip(offset)
        .take(limit)
        .map(|n| note_json(n))
        .collect();
    let mut out = json!({ "total": total, "offset": offset, "notes": page });
    if offset.saturating_add(limit) < total {
        out["nextOffset"] = json!(offset + limit);
    }
    Ok(vec![text(&out)])
}

#[derive(Default)]
struct LabelCount {
    notes: usize,
    open: usize,
    resolved: usize,
}

fn label_counts(index: &mut Index) -> BTreeMap<String, LabelCount> {
    index.derive_all();
    let mut counts: BTreeMap<String, LabelCount> = BTreeMap::new();
    for n in index.notes() {
        let Some(d) = index.cached(&n.summary.id) else {
            continue;
        };
        let mut seen: Vec<&str> = Vec::new();
        for (name, resolved) in &d.labels {
            let c = counts.entry(name.clone()).or_default();
            if *resolved {
                c.resolved += 1;
            } else {
                c.open += 1;
            }
            if !seen.contains(&name.as_str()) {
                seen.push(name);
                c.notes += 1;
            }
        }
    }
    counts
}

#[allow(clippy::unnecessary_wraps)] // the signature every tool shares
fn list_labels(index: &mut Index, _args: &Map<String, Value>) -> ToolResult {
    let counts = label_counts(index);
    let labels: Vec<Value> = index
        .labels()
        .iter()
        .map(|l| {
            let c = counts.get(&l.name);
            json!({
                "name": l.name,
                "color": l.color,
                "notes": c.map_or(0, |c| c.notes),
                "open": c.map_or(0, |c| c.open),
                "resolved": c.map_or(0, |c| c.resolved),
            })
        })
        .collect();
    let mut out = json!({ "labels": labels });
    if index.labels().is_empty() {
        out["note"] = json!("This vault defines no labels.");
    }
    Ok(vec![text(&out)])
}

fn notes_with_label(index: &mut Index, args: &Map<String, Value>) -> ToolResult {
    let wanted = arg_str(args, "label")?.ok_or("label is required.")?.trim();
    let wanted = wanted
        .strip_prefix('[')
        .and_then(|w| w.strip_suffix(']'))
        .unwrap_or(wanted);
    let state = arg_str(args, "state")?.unwrap_or("any");
    if !matches!(state, "any" | "open" | "resolved") {
        return Err("state must be \"any\", \"open\" or \"resolved\".".into());
    }
    let limit = arg_usize(args, "limit", 100, 1, 1000)?;
    let name = index
        .labels()
        .iter()
        .find(|l| l.name == wanted)
        .or_else(|| {
            let lc = wanted.to_lowercase();
            index.labels().iter().find(|l| l.name.to_lowercase() == lc)
        })
        .map(|l| l.name.clone());
    let Some(name) = name else {
        let names: Vec<&str> = index.labels().iter().map(|l| l.name.as_str()).collect();
        return Err(if names.is_empty() {
            "This vault defines no labels.".to_string()
        } else {
            format!("Unknown label. Labels: {}", names.join(", "))
        });
    };
    index.derive_all();
    let mut notes = Vec::new();
    for n in index.notes() {
        let Some(d) = index.cached(&n.summary.id) else {
            continue;
        };
        let open = d.labels.iter().filter(|(l, r)| *l == name && !r).count();
        let resolved = d.labels.iter().filter(|(l, r)| *l == name && *r).count();
        let keep = match state {
            "open" => open > 0,
            "resolved" => resolved > 0,
            _ => open + resolved > 0,
        };
        if keep {
            let mut v = note_json(n);
            v["open"] = json!(open);
            v["resolved"] = json!(resolved);
            notes.push(v);
        }
    }
    let total = notes.len();
    notes.truncate(limit);
    Ok(vec![text(&json!({
        "label": name,
        "state": state,
        "total": total,
        "notes": notes,
    }))])
}

fn backlinks(index: &mut Index, args: &Map<String, Value>) -> ToolResult {
    let id = arg_id(index, args)?;
    index.derive_all();
    let ix = index.backlink_index();
    let mut out = Vec::new();
    for b in ix.backlinks(&id) {
        let Some(n) = index.note(&b.source) else {
            continue;
        };
        let mut v = note_json(n);
        v["embed"] = json!(b.embed);
        let offset = index.cached(&b.source).map(|d| d.body_offset);
        if let (Some(off), Some(t)) = (offset, index.text(&b.source)) {
            let at = off + b.link.from;
            let line = line_of(&t, at);
            v["line"] = json!(line);
            if let Some(l) = t.lines().nth(line - 1) {
                v["context"] = json!(clip(l, MAX_CONTEXT_CHARS));
            }
        }
        out.push(v);
    }
    let title = index.note(&id).map(|n| n.display_title.clone());
    Ok(vec![text(&json!({
        "id": id,
        "title": title,
        "backlinks": out,
    }))])
}

/// The text of a heading line (ATX) or of the lines above a setext underline.
fn heading_text(lines: &[&str], first: usize, last: usize, setext: bool) -> String {
    let raw = if setext {
        lines[first..last]
            .iter()
            .map(|l| l.trim())
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        let l = lines[first].trim_start_matches(' ');
        let l = l.trim_start_matches('#');
        let l = l.trim();
        // An optional closing sequence of `#`s preceded by a space.
        let stripped = l.trim_end_matches('#');
        if stripped.len() < l.len() && (stripped.is_empty() || stripped.ends_with([' ', '\t'])) {
            stripped.trim_end().to_string()
        } else {
            l.to_string()
        }
    };
    strip_inline_markup(&raw).trim().to_string()
}

fn outline(index: &mut Index, args: &Map<String, Value>) -> ToolResult {
    let id = arg_id(index, args)?;
    let record = index
        .read(&id)
        .ok_or_else(|| format!("The note {id} cannot be read."))?;
    let parsed = parse_note(&record.text);
    let body = markdown_body(&parsed);
    let first_line = line_of(&record.text, record.text.len() - parsed.source.body.len()) - 1;
    let scanned = scan_body(body);
    let (_, heads) = top_level_blocks(&scanned);
    let texts: Vec<&str> = scanned.iter().map(|l| l.text.as_str()).collect();
    let headings: Vec<Value> = heads
        .iter()
        .map(|h| {
            json!({
                "level": h.level,
                "text": heading_text(&texts, h.line, h.last, h.setext),
                "line": first_line + h.line + 1,
            })
        })
        .collect();
    Ok(vec![text(&json!({
        "id": id,
        "title": display_title(&parsed),
        "headings": headings,
    }))])
}

// ---- resources ----

struct Skill {
    id: String,
    name: Option<String>,
    description: Option<String>,
}

fn unquote(s: &str) -> String {
    let t = s.trim();
    let q = (t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\''));
    if q && t.len() >= 2 {
        t[1..t.len() - 1].to_string()
    } else {
        t.to_string()
    }
}

fn skills(index: &Index) -> Vec<Skill> {
    let names = index.vault().list_internal("skills").unwrap_or_default();
    let mut out = Vec::new();
    for file in names {
        let Some(id) = file.strip_suffix(".md") else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let Ok(Some(bytes)) = index
            .vault()
            .read_internal(&format!("skills/{file}"), MAX_SKILL_BYTES)
        else {
            continue;
        };
        let parsed = parse_note(&String::from_utf8_lossy(&bytes));
        let field = |k: &str| {
            parsed
                .entries
                .iter()
                .find(|e| e.key == k)
                .map(|e| unquote(&e.rest))
                .filter(|s| !s.is_empty())
        };
        out.push(Skill {
            id: id.to_string(),
            name: field("name"),
            description: field("description"),
        });
    }
    out
}

/// `resources/list`: the vault's skills, then every note, in pages.
pub fn resources_list(index: &mut Index, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let start = match params.get("cursor") {
        None | Some(Value::Null) => 0,
        Some(Value::String(c)) => c
            .parse::<usize>()
            .map_err(|_| RpcError::new(code::INVALID_PARAMS, "Invalid cursor."))?,
        Some(_) => return Err(RpcError::new(code::INVALID_PARAMS, "Invalid cursor.")),
    };
    index
        .fresh()
        .map_err(|e| RpcError::new(code::INTERNAL_ERROR, e))?;
    let skills: Vec<Value> = skills(index)
        .into_iter()
        .map(|s| {
            let mut v = json!({
                "uri": format!("{SKILL_URI}{}", s.id),
                "name": format!("skill: {}", s.name.as_deref().unwrap_or(&s.id)),
                "mimeType": "text/markdown",
            });
            if let Some(d) = s.description {
                v["description"] = json!(d);
            }
            v
        })
        .collect();
    let total = skills.len() + index.notes().len();
    let end = start.saturating_add(PAGE).min(total);
    let mut page = Vec::new();
    for i in start..end {
        if i < skills.len() {
            page.push(skills[i].clone());
        } else {
            let n = &index.notes()[i - skills.len()];
            page.push(json!({
                "uri": format!("{NOTE_URI}{}", n.summary.id),
                "name": n.display_title,
                "description": n.summary.path,
                "mimeType": "text/markdown",
                "size": n.summary.size,
            }));
        }
    }
    let mut out = json!({ "resources": page });
    if end < total {
        out["nextCursor"] = json!(end.to_string());
    }
    Ok(out)
}

/// `resources/templates/list`.
#[must_use]
pub fn resource_templates() -> Value {
    json!({
        "resourceTemplates": [{
            "uriTemplate": format!("{NOTE_URI}{{id}}"),
            "name": "note",
            "title": "Note by id",
            "description": "A note's Markdown text by its id (ULID).",
            "mimeType": "text/markdown"
        }]
    })
}

fn not_found(uri: &str) -> RpcError {
    RpcError {
        code: code::RESOURCE_NOT_FOUND,
        message: "Resource not found".into(),
        data: Some(json!({ "uri": uri })),
    }
}

fn is_skill_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `resources/read`.
pub fn resources_read(index: &mut Index, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let uri = params
        .get("uri")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::new(code::INVALID_PARAMS, "resources/read needs a uri."))?;
    index
        .fresh()
        .map_err(|e| RpcError::new(code::INTERNAL_ERROR, e))?;
    let text = if let Some(raw) = uri.strip_prefix(NOTE_URI) {
        let id = parse_id(raw).map_err(|_| not_found(uri))?;
        index.read(&id).ok_or_else(|| not_found(uri))?.text
    } else if let Some(id) = uri.strip_prefix(SKILL_URI) {
        if !is_skill_id(id) {
            return Err(not_found(uri));
        }
        let bytes = index
            .vault()
            .read_internal(&format!("skills/{id}.md"), MAX_SKILL_BYTES)
            .ok()
            .flatten()
            .ok_or_else(|| not_found(uri))?;
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        return Err(not_found(uri));
    };
    Ok(json!({
        "contents": [{ "uri": uri, "mimeType": "text/markdown", "text": text }]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_dates() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(951_782_400_000), "2000-02-29T00:00:00Z");
        assert_eq!(iso_utc(1_796_601_599_999), "2026-12-06T23:59:59Z");
    }

    #[test]
    fn query_terms_keep_phrases() {
        assert_eq!(
            query_terms("Alpha \"Beta gamma\"  delta"),
            vec!["alpha", "beta gamma", "delta"]
        );
        assert!(query_terms("  \"\" ").is_empty());
    }

    #[test]
    fn ids_are_validated() {
        assert!(parse_id("../../etc/passwd").is_err());
        assert_eq!(
            parse_id(" postapad://note/01jd0000000000000000000001 ").unwrap(),
            "01JD0000000000000000000001"
        );
    }

    #[test]
    fn heading_texts() {
        let lines = ["## Plan ##", "# C# notes", "Setext", "===="];
        assert_eq!(heading_text(&lines, 0, 0, false), "Plan");
        assert_eq!(heading_text(&lines, 1, 1, false), "C# notes");
        assert_eq!(heading_text(&lines, 2, 3, true), "Setext");
    }

    #[test]
    fn snippets_cut_long_lines() {
        let line = format!("{}needle{}", "a".repeat(200), "b".repeat(300));
        let (n, s) = snippet(&format!("x\n{line}"), "needle").unwrap();
        assert_eq!(n, 2);
        assert!(s.starts_with('…') && s.ends_with('…') && s.contains("needle"));
        assert!(!is_skill_id("../x") && !is_skill_id(".x") && is_skill_id("find-links"));
    }

    #[test]
    fn an_id_miss_refreshes_the_index_once() {
        use postapad_vault::ReadOnlyVault;
        let d = std::env::temp_dir().join(format!("postapad-mcp-miss-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let mut index = Index::new(
            ReadOnlyVault::open(&d).unwrap(),
            std::time::Duration::from_secs(3600),
        );
        index.fresh().unwrap();
        let id = "01JD0000000000000000000001";
        std::fs::write(
            d.join("n.md"),
            format!(
                "---
id: {id}
postapad: 1
---
# N
"
            ),
        )
        .unwrap();
        let mut args = Map::new();
        args.insert("id".into(), Value::String(id.into()));
        assert_eq!(arg_id(&mut index, &args).unwrap(), id);
        args.insert(
            "id".into(),
            Value::String("01JD0000000000000000000009".into()),
        );
        assert!(arg_id(&mut index, &args).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
