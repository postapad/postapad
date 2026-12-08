//! `postapad share pack|open|verify`: share bundles (`docs/SHARE.md`) from the command line.
//!
//! - `pack` writes a bundle from a folder vault or an export (all notes with an id, or the given
//!   ids), or from a JSON spec of exact inputs (`--spec`, the shape of a `pack` case in
//!   `fixtures/share/cases.json`).
//! - `open` is a dry run: it lists every item's verdict and, with `--vault`, the import plan.
//! - `verify` only says whether a bundle is complete and intact, by its exit code.
//! - `encrypt` and `decrypt` wrap and unwrap a bundle in age (`share_age.rs`); `open` and
//!   `verify` decrypt an encrypted bundle first when given its passphrase or identity.
//!
//! Nothing here writes into a vault.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use postapad_core::content::{find_labels, markdown_body};
use postapad_core::format::{is_ulid, parse_note, same_ulid};
use postapad_core::share::manifest::{
    is_attachment_share_path, is_note_share_path, is_unsafe_share_path,
};
use postapad_core::share::{
    SHARE_MANIFEST_PATH, ShareAgeErrorCode, ShareAttachmentInput, ShareBundle, ShareBundleInput,
    ShareConflictChoice, ShareImportPlan, ShareItem, ShareItemVerdict, ShareNoteInput,
    ShareOpenResult, ShareVaultFileInput, decrypt_share_bundle, is_age_file, open_share_bundle,
    plan_share_import, sha256_hex, share_bundle_file_name, write_share_bundle,
};
use postapad_core::vault::{
    LABELS_FILE_PATH, LabelsFileLabel, LabelsFileParse, LabelsFileStatus, parse_labels_file,
    resolve_labels, write_labels_file,
};
use serde_json::{Value, json};

use crate::archive::Archive;
use crate::share_age::{self, KeyArgs};

const USAGE: &str = "usage: postapad share pack <dir|zip> [<note id>...] [-o <out.zip>] [--created <YYYY-MM-DDTHH:MM:SSZ>] [--generator <text>] [--no-attachments] [--no-labels]
       postapad share pack --spec <input.json> -o <out.zip>
       postapad share open [--json] [--vault <dir|zip>] [--skip-conflicts] <bundle.zip>
       postapad share verify [--json] <bundle.zip>
{AGE_USAGE}
exit codes of open, verify and decrypt: 0 = bundle opens and every item is ok (open: also a plain ZIP),
1 = some items are refused or unlisted, 3 = the whole file is refused (verify: also a plain ZIP), 2 = usage or I/O error";

fn usage() -> String {
    USAGE.replace("{AGE_USAGE}", share_age::USAGE)
}

/// Exit code when the whole file is refused.
const REFUSED: u8 = 3;

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    match args.first().map(String::as_str) {
        Some("pack") => pack(&args[1..]),
        Some("open") => open(&args[1..], false),
        Some("verify") => open(&args[1..], true),
        Some("encrypt") => share_age::encrypt(&args[1..]),
        Some("decrypt") => share_age::decrypt(&args[1..]),
        _ => Err(usage()),
    }
}

// ---- pack ----

#[derive(Default)]
struct PackArgs {
    source: Option<String>,
    ids: Vec<String>,
    out: Option<String>,
    spec: Option<String>,
    created: Option<String>,
    generator: Option<String>,
    attachments: bool,
    labels: bool,
}

fn parse_pack_args(args: &[String]) -> Result<PackArgs, String> {
    let mut a = PackArgs {
        attachments: true,
        labels: true,
        ..PackArgs::default()
    };
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        let mut value = |name: &str| {
            it.next()
                .cloned()
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match arg.as_str() {
            "-o" | "--out" => a.out = Some(value("-o")?),
            "--spec" => a.spec = Some(value("--spec")?),
            "--created" => a.created = Some(value("--created")?),
            "--generator" => a.generator = Some(value("--generator")?),
            "--no-attachments" => a.attachments = false,
            "--no-labels" => a.labels = false,
            s if s.starts_with('-') => return Err(format!("unexpected argument {s}\n{}", usage())),
            s if a.source.is_none() => a.source = Some(s.to_string()),
            s => a.ids.push(s.to_string()),
        }
    }
    Ok(a)
}

/// UTC `YYYY-MM-DDTHH:MM:SSZ` of now.
fn now_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let days = i64::try_from(secs / 86_400).unwrap_or(0);
    let rem = secs % 86_400;
    // Civil date from days since 1970-01-01 (H. Hinnant's algorithm).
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

fn str_field<'a>(v: &'a Value, key: &str, what: &str) -> Result<&'a str, String> {
    v[key]
        .as_str()
        .ok_or_else(|| format!("{what}: `{key}` must be a string"))
}

/// Reads a spec: `{created, generator, notes: [{id, path, source}], attachments: [{noteId, path,
/// source}], vaultFiles: [{path, source}]}`; `source` paths are relative to the spec's folder.
fn input_from_spec(spec: &Path) -> Result<ShareBundleInput, String> {
    let bytes = std::fs::read(spec).map_err(|e| format!("cannot read {}: {e}", spec.display()))?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|e| format!("bad spec JSON: {e}"))?;
    let dir = spec.parent().unwrap_or(Path::new("."));
    let load = |item: &Value, what: &str| -> Result<Vec<u8>, String> {
        let src = dir.join(str_field(item, "source", what)?);
        std::fs::read(&src).map_err(|e| format!("cannot read {}: {e}", src.display()))
    };
    let items = |key: &str| v[key].as_array().cloned().unwrap_or_default();
    let mut input = ShareBundleInput {
        created: str_field(&v, "created", "spec")?.into(),
        generator: str_field(&v, "generator", "spec")?.into(),
        ..ShareBundleInput::default()
    };
    for n in items("notes") {
        input.notes.push(ShareNoteInput {
            id: str_field(&n, "id", "note")?.into(),
            path: str_field(&n, "path", "note")?.into(),
            data: load(&n, "note")?,
        });
    }
    for a in items("attachments") {
        input.attachments.push(ShareAttachmentInput {
            note_id: str_field(&a, "noteId", "attachment")?.into(),
            path: str_field(&a, "path", "attachment")?.into(),
            data: load(&a, "attachment")?,
        });
    }
    for f in items("vaultFiles") {
        input.vault_files.push(ShareVaultFileInput {
            path: str_field(&f, "path", "vault file")?.into(),
            data: load(&f, "vault file")?,
        });
    }
    Ok(input)
}

struct VaultNote {
    id: String,
    path: String,
    data: Vec<u8>,
}

/// Notes (with a valid id), attachments by folder and the labels file of a vault or export.
struct VaultFiles {
    notes: Vec<VaultNote>,
    attachments: Vec<(String, String, Vec<u8>)>,
    labels: Option<Vec<u8>>,
}

fn is_md(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() > 3 && b[b.len() - 3..].eq_ignore_ascii_case(b".md")
}

fn load_vault(archive: &Archive, warn: &mut Vec<String>) -> Result<VaultFiles, String> {
    let mut v = VaultFiles {
        notes: Vec::new(),
        attachments: Vec::new(),
        labels: None,
    };
    let mut seen_ids = HashSet::new();
    for f in &archive.files {
        let parts: Vec<&str> = f.path.split('/').collect();
        let first = parts[0];
        if first.eq_ignore_ascii_case(".postapad") {
            if f.path.eq_ignore_ascii_case(LABELS_FILE_PATH) {
                v.labels = Some(archive.read(f)?);
            }
            continue;
        }
        if parts[..parts.len() - 1].iter().any(|d| d.starts_with('.')) {
            continue;
        }
        if parts.len() > 1 && first.eq_ignore_ascii_case("attachments") {
            let path = format!("attachments/{}", parts[1..].join("/"));
            if parts.len() == 3
                && !is_unsafe_share_path(&path)
                && is_attachment_share_path(&path, parts[1])
            {
                v.attachments
                    .push((parts[1].to_string(), path, archive.read(f)?));
            } else {
                warn.push(format!(
                    "{}: skipped, not a shareable attachment path",
                    f.path
                ));
            }
            continue;
        }
        if !is_md(parts[parts.len() - 1]) || parts.iter().any(|p| p.starts_with('.')) {
            continue;
        }
        if is_unsafe_share_path(&f.path) || !is_note_share_path(&f.path) {
            warn.push(format!("{}: skipped, the path cannot be shared", f.path));
            continue;
        }
        let data = archive.read(f)?;
        let id = std::str::from_utf8(&data)
            .ok()
            .and_then(|t| parse_note(t).id);
        let Some(id) = id else {
            warn.push(format!("{}: skipped, the note has no id yet", f.path));
            continue;
        };
        if !seen_ids.insert(id.to_ascii_uppercase()) {
            warn.push(format!("{}: skipped, another note has the id {id}", f.path));
            continue;
        }
        v.notes.push(VaultNote {
            id,
            path: f.path.clone(),
            data,
        });
    }
    Ok(v)
}

/// `.postapad/labels.json` reduced to the labels the shared notes use (entries kept byte for
/// byte), or `None` when they use none or the file cannot be read.
fn labels_subset(
    text_bytes: &[u8],
    notes: &[VaultNote],
    warn: &mut Vec<String>,
) -> Option<Vec<u8>> {
    let Ok(text) = std::str::from_utf8(text_bytes) else {
        warn.push(format!("{LABELS_FILE_PATH}: not UTF-8, left out"));
        return None;
    };
    let LabelsFileParse::Ok {
        status: LabelsFileStatus::Valid,
        entries,
        ..
    } = parse_labels_file(text)
    else {
        warn.push(format!(
            "{LABELS_FILE_PATH}: invalid or newer label definitions, left out"
        ));
        return None;
    };
    let resolved = resolve_labels(&entries);
    let names: Vec<String> = resolved.iter().map(|l| l.name.clone()).collect();
    let mut used = HashSet::new();
    for n in notes {
        if let Ok(t) = std::str::from_utf8(&n.data) {
            let parsed = parse_note(t);
            used.extend(
                find_labels(markdown_body(&parsed), &names)
                    .into_iter()
                    .map(|l| l.name),
            );
        }
    }
    let kept: Vec<LabelsFileLabel> = resolved
        .iter()
        .filter(|l| used.contains(&l.name))
        .map(|l| {
            let e = &entries[l.index];
            LabelsFileLabel {
                name: e.name.clone(),
                color: e.color.clone(),
                slot: e.slot,
                from: Some(l.index),
            }
        })
        .collect();
    if kept.is_empty() {
        return None;
    }
    let subset = write_labels_file(Some(text), &kept).ok();
    if subset.is_none() {
        warn.push(format!("{LABELS_FILE_PATH}: cannot be reduced, left out"));
    }
    subset.map(String::into_bytes)
}

fn input_from_vault(
    a: &PackArgs,
    source: &str,
    warn: &mut Vec<String>,
) -> Result<(ShareBundleInput, Option<String>), String> {
    let archive = Archive::open(Path::new(source))?;
    for p in &archive.problems {
        warn.push(p.clone());
    }
    let vault = load_vault(&archive, warn)?;
    let mut notes: Vec<VaultNote> = if a.ids.is_empty() {
        vault.notes
    } else {
        let mut picked = Vec::new();
        let mut pool = vault.notes;
        for id in &a.ids {
            if !is_ulid(id) {
                return Err(format!("not a note id: {id}"));
            }
            let at = pool
                .iter()
                .position(|n| same_ulid(&n.id, id))
                .ok_or_else(|| format!("no note with the id {id}"))?;
            picked.push(pool.swap_remove(at));
        }
        picked
    };
    if notes.is_empty() {
        return Err("no notes to share".into());
    }
    notes.sort_by(|x, y| {
        (x.id.to_ascii_uppercase(), &x.path).cmp(&(y.id.to_ascii_uppercase(), &y.path))
    });
    let single = (notes.len() == 1).then(|| {
        let p = &notes[0].path;
        p.rsplit('/').next().unwrap_or(p).to_string()
    });
    let mut input = ShareBundleInput {
        created: a.created.clone().unwrap_or_else(now_utc),
        generator: a
            .generator
            .clone()
            .unwrap_or_else(|| format!("postapad-cli {}", env!("CARGO_PKG_VERSION"))),
        ..ShareBundleInput::default()
    };
    if a.attachments {
        let mut atts = vault.attachments;
        atts.sort_by(|x, y| x.1.cmp(&y.1));
        for n in &notes {
            for (dir, path, data) in atts.iter().filter(|(d, _, _)| same_ulid(d, &n.id)) {
                input.attachments.push(ShareAttachmentInput {
                    note_id: dir.clone(),
                    path: path.clone(),
                    data: data.clone(),
                });
            }
        }
    }
    if a.labels
        && let Some(bytes) = vault.labels.as_deref()
        && let Some(subset) = labels_subset(bytes, &notes, warn)
    {
        input.vault_files.push(ShareVaultFileInput {
            path: LABELS_FILE_PATH.into(),
            data: subset,
        });
    }
    input.notes = notes
        .into_iter()
        .map(|n| ShareNoteInput {
            id: n.id,
            path: n.path,
            data: n.data,
        })
        .collect();
    Ok((input, single))
}

fn pack(args: &[String]) -> Result<ExitCode, String> {
    let a = parse_pack_args(args)?;
    let mut warn = Vec::new();
    let (input, single) = match (&a.spec, &a.source) {
        (Some(spec), None) if a.ids.is_empty() => (input_from_spec(Path::new(spec))?, None),
        (None, Some(source)) => input_from_vault(&a, source, &mut warn)?,
        _ => return Err(usage()),
    };
    let bytes = write_share_bundle(&input).map_err(|e| format!("cannot pack: {e}"))?;
    let out = match &a.out {
        Some(o) => PathBuf::from(o),
        None => PathBuf::from(
            share_bundle_file_name(&input.created, single.as_deref()).map_err(|e| e.0)?,
        ),
    };
    std::fs::write(&out, &bytes).map_err(|e| format!("cannot write {}: {e}", out.display()))?;
    for w in &warn {
        eprintln!("postapad: warning: {w}");
    }
    println!(
        "{}: {} notes, {} attachments, {} vault files, {} bytes",
        out.display(),
        input.notes.len(),
        input.attachments.len(),
        input.vault_files.len(),
        bytes.len()
    );
    Ok(ExitCode::SUCCESS)
}

// ---- open / verify ----

fn items_json(list: &[ShareItem], id_key: Option<&str>) -> Value {
    Value::Array(
        list.iter()
            .map(|it| {
                let mut o = json!({ "path": it.path, "verdict": it.verdict.as_str() });
                if let Some(k) = id_key {
                    o[k] = json!(it.id);
                }
                o
            })
            .collect(),
    )
}

/// The open result in the shape of an `open` case's `expect` (`fixtures/share/README.md`), plus
/// `message` for a refused file.
pub fn open_json(r: &ShareOpenResult) -> Value {
    match r {
        ShareOpenResult::Invalid { error, message } => {
            json!({ "status": "invalid", "error": error.as_str(), "message": message })
        }
        ShareOpenResult::Plain { files } => json!({
            "status": "ok",
            "kind": "plain",
            "files": files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
        }),
        ShareOpenResult::Bundle(b) => json!({
            "status": "ok",
            "kind": "bundle",
            "created": b.manifest.created,
            "generator": b.manifest.generator,
            "notes": items_json(&b.notes, Some("id")),
            "attachments": items_json(&b.attachments, Some("noteId")),
            "vaultFiles": items_json(&b.vault_files, None),
            "unlisted": b.unlisted,
        }),
    }
}

fn plan_json(p: &ShareImportPlan) -> Value {
    json!({
        "conflicts": p.conflicts,
        "notes": p.notes.iter().map(|n| json!({ "path": n.path, "id": n.id, "action": n.action.as_str() })).collect::<Vec<_>>(),
        "attachments": p.attachments.iter().map(|a| json!({ "path": a.path, "action": a.action.as_str() })).collect::<Vec<_>>(),
        "vaultFiles": p.vault_files.iter().map(|(path, _)| path.as_str()).collect::<Vec<_>>(),
        "refused": p.refused.iter().map(|r| json!({ "list": r.list.as_str(), "path": r.path, "verdict": r.verdict.as_str() })).collect::<Vec<_>>(),
    })
}

/// Every stored note id (upper case) to the SHA-256 of its bytes: every `.md` file outside
/// `attachments/`, the trash under `.postapad/` included.
fn existing_notes(source: &str) -> Result<HashMap<String, String>, String> {
    let archive = Archive::open(Path::new(source))?;
    let mut out = HashMap::new();
    for f in &archive.files {
        if !is_md(&f.path)
            || f.path
                .split('/')
                .next()
                .is_some_and(|d| d.eq_ignore_ascii_case("attachments"))
        {
            continue;
        }
        let data = archive.read(f)?;
        if let Some(id) = std::str::from_utf8(&data)
            .ok()
            .and_then(|t| parse_note(t).id)
        {
            out.entry(id.to_ascii_uppercase())
                .or_insert_with(|| sha256_hex(&data));
        }
    }
    Ok(out)
}

fn complete(b: &ShareBundle) -> bool {
    b.notes
        .iter()
        .chain(&b.attachments)
        .chain(&b.vault_files)
        .all(|i| i.verdict == ShareItemVerdict::Ok)
        && b.unlisted.is_empty()
}

fn print_items(list_name: &str, items: &[ShareItem]) {
    for it in items {
        let path = it.path.as_deref().unwrap_or("(no path)");
        let id = it
            .id
            .as_deref()
            .map(|i| format!(" [{i}]"))
            .unwrap_or_default();
        println!("{:<17} {list_name:<11} {path}{id}", it.verdict.as_str());
    }
}

fn open(args: &[String], verify: bool) -> Result<ExitCode, String> {
    let mut json_out = false;
    let mut vault = None;
    let mut choice = ShareConflictChoice::KeepBoth;
    let mut file = None;
    let mut keys = KeyArgs::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if keys.take(a, &mut it)? {
            continue;
        }
        match a.as_str() {
            "--json" => json_out = true,
            "--vault" if !verify => vault = Some(it.next().ok_or("--vault needs a path")?.clone()),
            "--skip-conflicts" if !verify => choice = ShareConflictChoice::Skip,
            s if !s.starts_with('-') && file.is_none() => file = Some(s.to_string()),
            s => return Err(format!("unexpected argument {s}\n{}", usage())),
        }
    }
    let file = file.ok_or_else(usage)?;
    let mut bytes = std::fs::read(&file).map_err(|e| format!("cannot read {file}: {e}"))?;
    let encrypted = is_age_file(&bytes);
    if encrypted {
        match decrypt_share_bundle(&bytes, keys.load()?.keys()) {
            Ok(plain) => bytes = plain,
            Err(e) => {
                if json_out {
                    let mut v = share_age::refused_json(&e);
                    if verify {
                        v["ok"] = json!(false);
                    }
                    println!("{v}");
                } else if e.code == ShareAgeErrorCode::NoKey {
                    println!(
                        "refused (no-key): the bundle is encrypted; give --passphrase-file or -i"
                    );
                } else {
                    println!("refused ({}): {}", e.code.as_str(), e.message);
                }
                return Ok(ExitCode::from(REFUSED));
            }
        }
    }
    let result = open_share_bundle(&bytes);
    let plan = match (&result, &vault) {
        (ShareOpenResult::Bundle(b), Some(v)) => {
            Some(plan_share_import(b, &existing_notes(v)?, choice))
        }
        _ => None,
    };
    let code = match &result {
        ShareOpenResult::Invalid { .. } => REFUSED,
        ShareOpenResult::Plain { .. } => {
            if verify {
                REFUSED
            } else {
                0
            }
        }
        ShareOpenResult::Bundle(b) => u8::from(!complete(b)),
    };
    if json_out {
        let mut v = open_json(&result);
        if encrypted {
            v["encrypted"] = json!(true);
        }
        if let Some(p) = &plan {
            v["plan"] = plan_json(p);
        }
        if verify {
            v["ok"] = json!(code == 0);
        }
        println!("{v}");
        return Ok(ExitCode::from(code));
    }
    match &result {
        ShareOpenResult::Invalid { error, message } => {
            println!("refused ({}): {message}", error.as_str());
        }
        ShareOpenResult::Plain { files } => {
            if verify {
                println!(
                    "refused: a plain ZIP without {SHARE_MANIFEST_PATH} ({} files)",
                    files.len()
                );
            } else {
                println!(
                    "plain ZIP without {SHARE_MANIFEST_PATH}: {} files import the ordinary way",
                    files.len()
                );
                for f in files {
                    println!("  {}", f.name);
                }
            }
        }
        ShareOpenResult::Bundle(b) => {
            if !verify {
                if encrypted {
                    println!("decrypted with the given key");
                }
                println!(
                    "share bundle created {} by {}",
                    b.manifest.created, b.manifest.generator
                );
                print_items("note", &b.notes);
                print_items("attachment", &b.attachments);
                print_items("vault-file", &b.vault_files);
                for u in &b.unlisted {
                    println!("{:<17} {:<11} {u}", "unlisted", "entry");
                }
            }
            let refused = b
                .notes
                .iter()
                .chain(&b.attachments)
                .chain(&b.vault_files)
                .filter(|i| i.verdict != ShareItemVerdict::Ok)
                .count();
            println!(
                "{}: {} notes, {} attachments, {} vault files, {refused} refused, {} unlisted",
                if complete(b) { "ok" } else { "INCOMPLETE" },
                b.notes.len(),
                b.attachments.len(),
                b.vault_files.len(),
                b.unlisted.len()
            );
            if let Some(p) = &plan {
                println!("import plan ({} conflicts):", p.conflicts);
                for n in &p.notes {
                    println!("  {:<15} {}", n.action.as_str(), n.path);
                }
                for a in &p.attachments {
                    println!("  {:<15} {}", a.action.as_str(), a.path);
                }
                for (path, _) in &p.vault_files {
                    println!("  {:<15} {path}", "merge");
                }
            }
        }
    }
    Ok(ExitCode::from(code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn now_is_a_created_stamp() {
        let n = now_utc();
        assert!(share_bundle_file_name(&n, None).is_ok(), "{n}");
    }

    #[test]
    fn pack_args() {
        let args: Vec<String> = [
            "vault",
            "01JFD3R0000000000000000001",
            "-o",
            "x.zip",
            "--no-labels",
        ]
        .iter()
        .map(ToString::to_string)
        .collect();
        let a = parse_pack_args(&args).unwrap();
        assert_eq!(a.source.as_deref(), Some("vault"));
        assert_eq!(a.ids, ["01JFD3R0000000000000000001"]);
        assert_eq!(a.out.as_deref(), Some("x.zip"));
        assert!(!a.labels && a.attachments);
    }
}
