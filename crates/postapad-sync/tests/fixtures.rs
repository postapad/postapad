//! The language-neutral live sync corpus (`fixtures/sync/`, contract in
//! `fixtures/sync/README.md` and `docs/SYNC.md`), run by this crate exactly as the TypeScript
//! suite runs it. A custom harness: every case is reported as `<file>/<section>/<id>`; any
//! failure fails the run.

mod common;

use std::process::ExitCode;

use common::{
    DOC_OPS, HUB_OPS, from_hex, info, join, load, open, options, run_scenario, scenarios, to_hex,
    y_frame,
};
use postapad_sync::doc::{NoteDoc, ORIGIN_EXTERNAL, ORIGIN_LOCAL};
use postapad_sync::frames::{SyncFrame, SyncMessageType, decode_frame, encode_frame};
use postapad_sync::hub::{HubLimits, NoteHub, ResumeOutcome};
use postapad_sync::lib0::Reader;
use postapad_sync::lineage::{FallbackResult, fallback_merge};
use postapad_sync::materialize::{
    FmMap, fm_for_prefix, fm_map_of_prefix, is_valid_fm_raw, materialize_text, split_prefix,
};
use postapad_sync::policy::Access;
use postapad_sync::rebase::{RebaseKind, rebase};
use serde_json::Value;

struct Report {
    passed: usize,
    failed: Vec<String>,
}

impl Report {
    fn case(&mut self, name: &str, result: Result<(), String>) {
        match result {
            Ok(()) => {
                self.passed += 1;
                println!("ok   {name}");
            }
            Err(e) => {
                println!("FAIL {name}: {e}");
                self.failed.push(name.to_string());
            }
        }
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str()
        .unwrap_or_else(|| panic!("field {k} is not a string"))
}

fn fm_of(v: &Value) -> Option<FmMap> {
    v.as_object().map(|o| {
        o.iter()
            .map(|(k, raw)| (k.clone(), raw.as_str().expect("raw entry").to_string()))
            .collect()
    })
}

fn check(cond: bool, msg: impl FnOnce() -> String) -> Result<(), String> {
    if cond { Ok(()) } else { Err(msg()) }
}

fn cases<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

fn materialize_cases(r: &mut Report) {
    let c = load("materialize.json");
    for x in cases(&c, "roundTrip") {
        let name = format!("materialize.json/roundTrip/{}", s(x, "id"));
        r.case(
            &name,
            (|| {
                let file = s(x, "file");
                let (prefix, body) = split_prefix(file);
                check(prefix == s(x, "prefix") && body == s(x, "body"), || {
                    format!("split {prefix:?} + {body:?}")
                })?;
                let want = fm_of(&x["fm"]);
                check(fm_map_of_prefix(&prefix) == want, || "fm of prefix".into())?;
                let doc =
                    NoteDoc::create_lineage(file, &info(), Some(1)).map_err(|e| e.to_string())?;
                check(doc.prefix0() == prefix, || "fm0.prefix".into())?;
                check(doc.read_fm() == want.unwrap_or_default(), || {
                    "doc fm".into()
                })?;
                let text = doc.materialize();
                check(text == file, || format!("materialized {text:?}"))
            })(),
        );
    }
    for x in cases(&c, "prefix") {
        let name = format!("materialize.json/prefix/{}", s(x, "id"));
        let fm = fm_of(&x["fm"]).unwrap_or_default();
        let got = materialize_text(s(x, "prefix0"), &fm, s(x, "body"));
        r.case(
            &name,
            check(got == s(x, "expected"), || format!("got {got:?}")),
        );
    }
    for x in cases(&c, "forPrefix") {
        let name = format!("materialize.json/forPrefix/{}", s(x, "id"));
        let got = fm_for_prefix(s(x, "prefix0"), s(x, "prefix"));
        r.case(
            &name,
            check(got == fm_of(&x["fm"]), || format!("got {got:?}")),
        );
    }
    for x in cases(&c, "validRaw") {
        let name = format!("materialize.json/validRaw/{}", s(x, "id"));
        let got = is_valid_fm_raw(s(x, "key"), s(x, "raw"));
        let want = x["valid"].as_bool().expect("valid");
        r.case(&name, check(got == want, || format!("got {got}")));
    }
}

fn rebase_cases(r: &mut Report) {
    let c = load("rebase.json");
    for x in cases(&c, "cases") {
        let name = format!("rebase.json/{}", s(x, "id"));
        r.case(
            &name,
            (|| {
                let doc = NoteDoc::create_lineage(s(x, "file"), &info(), Some(1))
                    .map_err(|e| e.to_string())?;
                let kind = rebase(&doc, s(x, "external"), ORIGIN_EXTERNAL)
                    .map_err(|e| e.to_string())?
                    .kind;
                check(kind.as_str() == s(x, "result"), || {
                    format!("result {}", kind.as_str())
                })?;
                let want = if kind == RebaseKind::NewLineage {
                    s(x, "file")
                } else {
                    s(x, "external")
                };
                let text = doc.materialize();
                check(text == want, || format!("materialized {text:?}"))
            })(),
        );
    }
}

fn fallback_cases(r: &mut Report) {
    let c = load("fallback.json");
    for x in cases(&c, "cases") {
        let name = format!("fallback.json/{}", s(x, "id"));
        let got = fallback_merge(s(x, "base"), s(x, "local"), s(x, "remote"));
        let ok = match (&got, s(x, "result")) {
            (FallbackResult::Unchanged, "unchanged") => true,
            (FallbackResult::Clean(t), "clean") => t == s(x, "text"),
            (FallbackResult::Conflict(reason), "conflict") => reason.as_str() == s(x, "reason"),
            _ => false,
        };
        r.case(&name, check(ok, || format!("got {got:?}")));
    }
}

fn resume_cases(r: &mut Report) {
    let c = load("resume.json");
    for x in cases(&c, "cases") {
        let name = format!("resume.json/{}", s(x, "id"));
        let mut hub = open(s(x, "state"));
        let got = hub.resume(s(x, "saved"), s(x, "file"));
        let kind = match &got {
            ResumeOutcome::External => "external",
            ResumeOutcome::Pending => "pending",
            ResumeOutcome::Merged(_) => "merged",
            ResumeOutcome::Conflict { .. } => "conflict",
        };
        let local_ok = match &got {
            ResumeOutcome::Conflict { local } => local == s(x, "state"),
            _ => true,
        };
        let ok = kind == s(x, "result")
            && local_ok
            && hub.text() == s(x, "text")
            && hub.unwritten() == x["unwritten"].as_bool().unwrap_or(false);
        r.case(
            &name,
            check(ok, || format!("got {kind}, text {:?}", hub.text())),
        );
    }
}

/// The frame a `frames.json` entry describes.
fn frame_of(f: &Value) -> Result<SyncFrame, String> {
    let note_id = s(f, "noteId").to_string();
    let lineage = || s(f, "lineage").to_string();
    let epoch = || f["epoch"].as_u64().ok_or("epoch");
    Ok(match s(f, "kind") {
        "subscribe" => SyncFrame::Subscribe {
            note_id,
            lineage: lineage(),
            epoch: epoch()?,
        },
        "subscribed" => SyncFrame::Subscribed {
            note_id,
            lineage: lineage(),
            epoch: epoch()?,
            access: if s(f, "access") == "edit" {
                Access::Edit
            } else {
                Access::Read
            },
        },
        "unsubscribe" => SyncFrame::Unsubscribe { note_id },
        "y" => {
            let y = from_hex(s(f, "yHex"));
            let mut rd = Reader::new(&y);
            let kind = rd
                .var_uint()
                .and_then(SyncMessageType::from_code)
                .ok_or("y type")?;
            let payload = rd.var_bytes().ok_or("y payload")?.to_vec();
            SyncFrame::Y {
                note_id,
                kind,
                payload,
            }
        }
        "refused" => SyncFrame::Refused {
            note_id,
            reason: s(f, "reason").to_string(),
        },
        "lineage-changed" => SyncFrame::LineageChanged {
            note_id,
            lineage: lineage(),
            epoch: epoch()?,
            state_vector: from_hex(s(f, "svHex")),
        },
        other => return Err(format!("unknown kind {other}")),
    })
}

fn frame_cases(r: &mut Report) {
    let c = load("frames.json");
    for x in cases(&c, "frames") {
        let name = format!("frames.json/{}", s(x, "id"));
        r.case(
            &name,
            (|| {
                let frame = frame_of(&x["frame"])?;
                let hex = to_hex(&encode_frame(&frame));
                check(hex == s(x, "hex"), || format!("encoded {hex}"))?;
                let back = decode_frame(&from_hex(s(x, "hex")));
                check(back.as_ref() == Some(&frame), || {
                    format!("decoded {back:?}")
                })
            })(),
        );
    }
}

fn scenario_cases(r: &mut Report) {
    let all = scenarios();
    r.case(
        "scenarios/ids-and-ops",
        (|| {
            check(!all.is_empty(), || "no scenarios".into())?;
            for (file, sc) in &all {
                check(sc["format"] == 1, || format!("{file}: format"))?;
                check(format!("{}.json", s(sc, "id")) == *file, || {
                    format!("{file}: id")
                })?;
                let needs_hub = sc["needs"]
                    .as_array()
                    .is_some_and(|n| n.iter().any(|x| x == "hub"));
                for step in sc["steps"].as_array().into_iter().flatten() {
                    let op = s(step, "op");
                    check(DOC_OPS.contains(&op) || HUB_OPS.contains(&op), || {
                        format!("{file}: op {op}")
                    })?;
                    check(!HUB_OPS.contains(&op) || needs_hub, || {
                        format!("{file}: {op} needs the hub")
                    })?;
                    if step["forged"] == true {
                        check(step["update"].is_string(), || {
                            format!("{file}: forged update")
                        })?;
                    }
                }
            }
            Ok(())
        })(),
    );
    for (file, sc) in &all {
        let needs_hub = sc["needs"]
            .as_array()
            .is_some_and(|n| n.iter().any(|x| x == "hub"));
        if !needs_hub {
            let name = format!("scenarios/{file} (document)");
            r.case(&name, run(sc, false));
        }
        let name = format!("scenarios/{file} (hub)");
        r.case(&name, run(sc, true));
    }
}

/// `hostile-updates.json`: bytes the hub must refuse as `malformed` before decoding them (or
/// accept, for the controls), sent by an editor as an update or as a step 1 state vector.
fn hostile_cases(r: &mut Report) {
    let c = load("hostile-updates.json");
    for x in cases(&c, "cases") {
        let name = format!("hostile-updates.json/{}", s(x, "id"));
        r.case(
            &name,
            (|| {
                let mut bytes = Vec::new();
                for part in cases(x, "parts") {
                    let one = from_hex(s(part, "hex"));
                    for _ in 0..part["times"].as_u64().unwrap_or(1) {
                        bytes.extend_from_slice(&one);
                    }
                }
                let kind = match s(x, "target") {
                    "update" => SyncMessageType::Update,
                    "step1" => SyncMessageType::Step1,
                    other => return Err(format!("unknown target {other}")),
                };
                let limits = HubLimits {
                    max_refs: x["maxRefs"]
                        .as_u64()
                        .map_or(HubLimits::default().max_refs, |n| n as usize),
                    max_ref_work: x["maxRefWork"]
                        .as_u64()
                        .unwrap_or(HubLimits::default().max_ref_work),
                    ..HubLimits::default()
                };
                let mut hub = NoteHub::open(s(&c, "file"), &info(), &options(limits))
                    .map_err(|e| e.to_string())?;
                join(&mut hub, 2, postapad_sync::policy::Role::Editor);
                let out = hub.handle_frame(2, &y_frame(kind, bytes));
                let got = out.refused.map(postapad_sync::hub::RefusalReason::code);
                let want = x["refused"].as_str();
                check(got == want, || {
                    format!("refusal {got:?}, expected {want:?}")
                })
            })(),
        );
    }
}

/// Every edit of a `ref-budget.json` step, expanded (`times` edits, each `stride` units after the
/// one before), in order: `(at, delete, insert)`.
fn ref_budget_edits(step: &Value) -> Vec<(u32, u32, String)> {
    let mut out = Vec::new();
    let Some(edits) = step["edits"].as_array() else {
        return out;
    };
    for e in edits {
        let at = e["at"].as_i64().unwrap_or(0);
        let stride = e["stride"].as_i64().unwrap_or(0);
        let delete = u32::try_from(e["delete"].as_u64().unwrap_or(0)).unwrap_or(u32::MAX);
        let insert = e["insert"].as_str().unwrap_or("").to_string();
        for i in 0..e["times"].as_i64().unwrap_or(1) {
            let index = u32::try_from(at + i * stride).unwrap_or(u32::MAX);
            out.push((index, delete, insert.clone()));
        }
    }
    out
}

/// A v1 update with no structs whose delete set holds `count` ranges of `length` units of
/// `client`, the i-th starting at clock i x (`length` + `gap`).
fn delete_ranges(r: &Value) -> Vec<u8> {
    fn var(mut n: u64, out: &mut Vec<u8>) {
        while n > 0x7f {
            out.push((n & 0x7f) as u8 | 0x80);
            n >>= 7;
        }
        out.push(n as u8);
    }
    let n = |k: &str| r[k].as_u64().unwrap_or(0);
    let mut u = vec![0, 1];
    var(n("client"), &mut u);
    var(n("count"), &mut u);
    for i in 0..n("count") {
        var(i * (n("length") + n("gap")), &mut u);
        var(n("length"), &mut u);
    }
    u
}

/// `ref-budget.json`: the hub's budget on the ids an update names outside itself. A guest edits
/// a note offline and sends what the hub lacks as one update; the hub accepts it (and then holds
/// the same text) or refuses it.
fn ref_budget_cases(r: &mut Report) {
    let c = load("ref-budget.json");
    let prefix = s(&c, "prefix");
    for x in cases(&c, "cases") {
        let name = format!("ref-budget.json/{}", s(x, "id"));
        r.case(
            &name,
            (|| {
                let lines = usize::try_from(x["lines"].as_u64().unwrap_or(0)).unwrap_or(0);
                let mut body: Vec<u16> = s(&c, "line").repeat(lines).encode_utf16().collect();
                let defaults = HubLimits::default();
                let limits = HubLimits {
                    max_refs: x["maxRefs"]
                        .as_u64()
                        .map_or(defaults.max_refs, |n| n as usize),
                    max_ref_work: x["maxRefWork"].as_u64().unwrap_or(defaults.max_ref_work),
                    ..defaults
                };
                let file = format!("{prefix}{}", String::from_utf16_lossy(&body));
                let mut hub =
                    NoteHub::open(&file, &info(), &options(limits)).map_err(|e| e.to_string())?;
                let guest = join(&mut hub, 2, postapad_sync::policy::Role::Editor);
                let steps = cases(x, "steps");
                for (n, step) in steps.iter().enumerate() {
                    let want = step["refused"].as_str();
                    check(want.is_none() || n + 1 == steps.len(), || {
                        "a refused step must be the last".to_string()
                    })?;
                    let edits = ref_budget_edits(step);
                    let update = if step["deleteRanges"].is_object() {
                        delete_ranges(&step["deleteRanges"])
                    } else if let Some(update) = step["update"].as_str() {
                        from_hex(update)
                    } else {
                        let hub_vector = hub.doc().state_vector();
                        guest.transact(ORIGIN_LOCAL, |d, txn| {
                            for (at, delete, insert) in &edits {
                                d.splice_body(txn, *at, *delete, insert);
                            }
                        });
                        guest.encode_diff_v1(&hub_vector)
                    };
                    let out = hub.handle_frame(2, &y_frame(SyncMessageType::Update, update));
                    let got = out.refused.map(postapad_sync::hub::RefusalReason::code);
                    check(got == want, || {
                        format!("step {n}: refusal {got:?}, expected {want:?}")
                    })?;
                    if want.is_some() {
                        break;
                    }
                    if let Some(after) = step["body"].as_str() {
                        body = after.encode_utf16().collect();
                    }
                    for (at, delete, insert) in &edits {
                        let at = *at as usize;
                        body.splice(at..at + *delete as usize, insert.encode_utf16());
                    }
                    let expected = format!("{prefix}{}", String::from_utf16_lossy(&body));
                    check(hub.text() == expected, || {
                        format!("step {n}: hub text differs")
                    })?;
                }
                Ok(())
            })(),
        );
    }
}

fn run(sc: &Value, hub: bool) -> Result<(), String> {
    let failures = run_scenario(sc, hub)?;
    check(failures.is_empty(), || failures.join("; "))
}

fn main() -> ExitCode {
    let mut r = Report {
        passed: 0,
        failed: Vec::new(),
    };
    materialize_cases(&mut r);
    rebase_cases(&mut r);
    fallback_cases(&mut r);
    resume_cases(&mut r);
    frame_cases(&mut r);
    scenario_cases(&mut r);
    hostile_cases(&mut r);
    ref_budget_cases(&mut r);
    println!(
        "\nfixtures/sync: {} passed, {} failed",
        r.passed,
        r.failed.len()
    );
    if r.failed.is_empty() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
