//! Runs `postapad mcp` over a copy of `fixtures/mcp/vault`: the MCP handshake, every tool, the
//! resources, malformed input, confinement (links and `..` never reach files outside the vault)
//! and that nothing in the vault is changed.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_postapad");
const INBOX: &str = "01JF00000000000000000000A1";
const PLAN: &str = "01JF00000000000000000000B2";
const MEETING: &str = "01JF00000000000000000000C3";
const TRASHED: &str = "01JF00000000000000000000D4";
const OUTSIDE: &str = "01JF00000000000000000000E5";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/mcp/vault")
}

fn temp_parent(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("postapad-mcp-test-{}-{tag}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for e in fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let target = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &target);
        } else {
            fs::copy(e.path(), target).unwrap();
        }
    }
}

/// Every file and folder below `dir` (not following links) with its size and modification time.
fn tree(dir: &Path, out: &mut BTreeMap<PathBuf, (u64, std::time::SystemTime)>) {
    for e in fs::read_dir(dir).unwrap() {
        let e = e.unwrap();
        let md = fs::symlink_metadata(e.path()).unwrap();
        out.insert(e.path(), (md.len(), md.modified().unwrap()));
        if md.is_dir() && !md.file_type().is_symlink() {
            tree(&e.path(), out);
        }
    }
}

/// Runs the server with `lines` on stdin, then end of input. Returns the stdout lines (each
/// checked to be one JSON value), stderr, and whether it exited successfully.
fn run(vault: &Path, lines: &[String]) -> (Vec<Value>, String, bool) {
    let mut child = Command::new(BIN)
        .arg("mcp")
        .arg("--vault")
        .arg(vault)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        for l in lines {
            stdin.write_all(l.as_bytes()).unwrap();
            stdin.write_all(b"\n").unwrap();
        }
    }
    let mut out = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut out)
        .unwrap();
    let mut err = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut err)
        .unwrap();
    let ok = child.wait().unwrap().success();
    let frames = out
        .lines()
        .map(|l| serde_json::from_str(l).unwrap_or_else(|_| panic!("stdout line is not JSON: {l}")))
        .collect();
    (frames, err, ok)
}

fn req(id: u64, method: &str, params: &Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string()
}

fn tool(id: u64, name: &str, args: &Value) -> String {
    req(
        id,
        "tools/call",
        &json!({ "name": name, "arguments": args }),
    )
}

fn by_id(frames: &[Value]) -> HashMap<String, Value> {
    frames
        .iter()
        .map(|f| (f["id"].to_string(), f.clone()))
        .collect()
}

/// The JSON of the first text content of a tool result.
fn tool_json(r: &Value) -> Value {
    assert_eq!(r["result"]["isError"], Value::Null, "tool failed: {r}");
    serde_json::from_str(r["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

fn ids(list: &Value) -> Vec<String> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn full_session_over_the_fixture_vault() {
    let parent = temp_parent("session");
    let vault = parent.join("vault");
    copy_dir(&fixture(), &vault);
    let mut before = BTreeMap::new();
    tree(&vault, &mut before);

    let init = req(
        1,
        "initialize",
        &json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "test", "version": "0" }
        }),
    );
    let lines = vec![
        init,
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string(),
        req(2, "tools/list", &json!({})),
        tool(3, "search_notes", &json!({ "query": "zeppelin" })),
        tool(4, "read_note", &json!({ "id": PLAN.to_lowercase() })),
        tool(5, "list_notes", &json!({})),
        tool(
            6,
            "list_notes",
            &json!({ "folder": "Projects", "filter": "회의" }),
        ),
        tool(7, "list_labels", &json!({})),
        tool(
            8,
            "notes_with_label",
            &json!({ "label": "todo", "state": "open" }),
        ),
        tool(9, "backlinks", &json!({ "id": PLAN })),
        tool(10, "outline", &json!({ "id": PLAN })),
        req(11, "resources/list", &json!({})),
        req(
            12,
            "resources/read",
            &json!({ "uri": format!("postapad://note/{INBOX}") }),
        ),
        req(
            13,
            "resources/read",
            &json!({ "uri": "postapad://skill/summarize" }),
        ),
        req(14, "resources/templates/list", &json!({})),
        tool(15, "read_note", &json!({ "id": TRASHED })),
        tool(16, "search_notes", &json!({ "query": "trashedsecret" })),
        tool(
            17,
            "search_notes",
            &json!({ "query": "\"quarterly zeppelin\" ship", "limit": 5 }),
        ),
        req(18, "ping", &json!({})),
        tool(19, "backlinks", &json!({ "id": INBOX })),
        tool(20, "read_note", &json!({ "id": "not-an-id" })),
        tool(21, "nope", &json!({})),
        req(
            22,
            "resources/read",
            &json!({ "uri": format!("postapad://note/{TRASHED}") }),
        ),
        tool(23, "list_notes", &json!({ "limit": 1, "sort": "path" })),
    ];
    let (frames, err, ok) = run(&vault, &lines);
    assert!(ok, "server failed: {err}");
    assert!(!err.contains("zeppelin"), "note content in the log");
    assert_eq!(
        frames.len(),
        lines.len() - 1,
        "one answer per request, none for the notification"
    );
    let r = by_id(&frames);

    let init = &r["1"]["result"];
    assert_eq!(init["protocolVersion"], "2025-06-18");
    assert_eq!(init["serverInfo"]["name"], "postapad");
    assert!(init["capabilities"]["tools"].is_object());
    assert!(init["capabilities"]["resources"].is_object());

    let names: Vec<&str> = r["2"]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "search_notes",
            "read_note",
            "list_notes",
            "list_labels",
            "notes_with_label",
            "backlinks",
            "outline"
        ]
    );
    for t in r["2"]["result"]["tools"].as_array().unwrap() {
        assert_eq!(t["annotations"]["readOnlyHint"], true);
        assert_eq!(t["inputSchema"]["type"], "object");
    }

    // Search: notes only (not the loose file, not the trash), case-insensitive.
    let s = tool_json(&r["3"]);
    let mut found = ids(&s["results"]);
    found.sort();
    assert_eq!(found, [PLAN, MEETING]);
    assert!(
        s["results"][0]["snippet"]
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("zeppelin")
    );

    // Read: metadata, then the exact text.
    let content = &r["4"]["result"]["content"];
    let meta: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(meta["id"], PLAN);
    assert_eq!(meta["title"], "Project plan");
    assert_eq!(meta["path"], "Projects/Project plan.md");
    let on_disk = fs::read_to_string(vault.join("Projects/Project plan.md")).unwrap();
    assert_eq!(content[1]["text"], on_disk);

    let all = tool_json(&r["5"]);
    assert_eq!(all["total"], 3);
    assert_eq!(ids(&all["notes"]), [INBOX, PLAN, MEETING]);
    let some = tool_json(&r["6"]);
    assert_eq!(ids(&some["notes"]), [MEETING]);

    let labels = tool_json(&r["7"]);
    let todo = &labels["labels"][0];
    assert_eq!(todo["name"], "todo");
    assert_eq!(todo["notes"], 2);
    assert_eq!(todo["open"], 2);
    assert_eq!(todo["resolved"], 1);
    assert_eq!(labels["labels"][2]["name"], "중요");
    assert_eq!(labels["labels"][2]["notes"], 1);

    let with = tool_json(&r["8"]);
    assert_eq!(ids(&with["notes"]), [INBOX, MEETING]);

    // Backlinks: an id link from the inbox, a title link and an embed from the meeting note.
    let back = tool_json(&r["9"]);
    let list = back["backlinks"].as_array().unwrap();
    assert!(list.iter().any(|b| b["id"] == INBOX && b["embed"] == false));
    assert!(
        list.iter()
            .any(|b| b["id"] == MEETING && b["embed"] == true)
    );
    assert!(list.iter().any(|b| b["id"] == MEETING
        && b["embed"] == false
        && b["context"].as_str().unwrap().contains("[[Project plan]]")));
    let inbox_link = list.iter().find(|b| b["id"] == INBOX).unwrap();
    assert_eq!(inbox_link["line"], 10);

    let out = tool_json(&r["10"]);
    assert_eq!(
        out["headings"],
        json!([
            { "level": 1, "text": "Project plan", "line": 6 },
            { "level": 2, "text": "Goals", "line": 8 },
            { "level": 2, "text": "Timeline", "line": 12 }
        ])
    );

    let res = r["11"]["result"]["resources"].as_array().unwrap();
    let uris: Vec<&str> = res.iter().map(|x| x["uri"].as_str().unwrap()).collect();
    assert_eq!(
        uris,
        [
            "postapad://skill/summarize".to_string(),
            format!("postapad://note/{INBOX}"),
            format!("postapad://note/{PLAN}"),
            format!("postapad://note/{MEETING}"),
        ]
    );
    assert_eq!(res[0]["name"], "skill: Summarize");
    assert_eq!(res[0]["description"], "Summarize a note in three bullets");
    assert_eq!(
        r["12"]["result"]["contents"][0]["text"],
        fs::read_to_string(vault.join("Inbox.md")).unwrap()
    );
    assert!(
        r["13"]["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("---\npostapad-skill: 1")
    );
    assert_eq!(
        r["14"]["result"]["resourceTemplates"][0]["uriTemplate"],
        "postapad://note/{id}"
    );

    // The trash is invisible.
    assert_eq!(r["15"]["result"]["isError"], true);
    assert_eq!(tool_json(&r["16"])["total"], 0);
    assert_eq!(ids(&tool_json(&r["17"])["results"]), [PLAN]);
    assert_eq!(r["18"]["result"], json!({}));
    // The trashed note's link to the inbox does not count.
    assert_eq!(tool_json(&r["19"])["backlinks"], json!([]));
    assert_eq!(r["20"]["result"]["isError"], true);
    assert_eq!(r["21"]["error"]["code"], -32602);
    assert_eq!(r["22"]["error"]["code"], -32002);
    let page = tool_json(&r["23"]);
    assert_eq!(page["nextOffset"], 1);
    assert_eq!(page["notes"].as_array().unwrap().len(), 1);

    let mut after = BTreeMap::new();
    tree(&vault, &mut after);
    assert_eq!(before, after, "the server changed the vault folder");
    let _ = fs::remove_dir_all(&parent);
}

#[test]
fn malformed_input_gets_errors_not_a_crash() {
    let parent = temp_parent("malformed");
    let vault = parent.join("vault");
    copy_dir(&fixture(), &vault);
    let lines = vec![
        "{not json".to_string(),
        "[]".to_string(),
        "42".to_string(),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "no/such/method" }).to_string(),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": [1] }).to_string(),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {} }).to_string(),
        json!({ "jsonrpc": "2.0", "id": {}, "method": "ping" }).to_string(),
        json!({ "jsonrpc": "2.0", "id": 4, "method": "resources/list", "params": { "cursor": "x" } })
            .to_string(),
        tool(5, "search_notes", &json!({ "query": 7 })),
        tool(6, "list_notes", &json!({ "limit": 0 })),
        json!({ "jsonrpc": "2.0", "method": "no/such/notification" }).to_string(),
        format!("[{},{}]", req(7, "ping", &json!({})), req(8, "ping", &json!({}))),
        String::new(),
        req(9, "ping", &json!({})),
    ];
    let (frames, err, ok) = run(&vault, &lines);
    assert!(ok, "server failed: {err}");
    let code = |i: usize| frames[i]["error"]["code"].as_i64().unwrap();
    assert_eq!(code(0), -32700);
    assert_eq!(frames[0]["id"], Value::Null);
    assert_eq!(code(1), -32600);
    assert_eq!(code(2), -32600);
    assert_eq!(code(3), -32601);
    assert_eq!(code(4), -32602);
    assert_eq!(code(5), -32602);
    assert_eq!(code(6), -32600);
    assert_eq!(code(7), -32602);
    assert_eq!(frames[8]["result"]["isError"], true);
    assert_eq!(frames[9]["result"]["isError"], true);
    assert_eq!(frames[10].as_array().unwrap().len(), 2);
    assert_eq!(frames[11]["id"], 9);
    assert_eq!(frames.len(), 12);
    let _ = fs::remove_dir_all(&parent);
}

#[test]
fn unknown_protocol_version_gets_the_newest_and_bad_vault_exits() {
    let parent = temp_parent("version");
    let vault = parent.join("vault");
    copy_dir(&fixture(), &vault);
    let (frames, _, ok) = run(
        &vault,
        &[req(
            1,
            "initialize",
            &json!({ "protocolVersion": "1999-01-01" }),
        )],
    );
    assert!(ok);
    assert_eq!(frames[0]["result"]["protocolVersion"], "2025-11-25");
    let status = Command::new(BIN)
        .args(["mcp", "--vault"])
        .arg(parent.join("missing"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(status.status.code(), Some(3));
    assert!(status.stdout.is_empty());
    let _ = fs::remove_dir_all(&parent);
}

/// Links a folder: a symbolic link, or on Windows a junction when symbolic links need rights
/// the test does not have.
fn link_dir(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(target, link).is_ok() {
            return true;
        }
        Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

fn link_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
}

#[test]
fn files_outside_the_vault_are_never_read() {
    let parent = temp_parent("confine");
    let vault = parent.join("vault");
    copy_dir(&fixture(), &vault);
    let outside = parent.join("outside");
    fs::create_dir_all(&outside).unwrap();
    let secret =
        format!("---\nid: {OUTSIDE}\npostapad: 1\n---\n# Secret\n\noutsidesecret hiddenpayload\n");
    fs::write(outside.join("Secret.md"), &secret).unwrap();
    fs::write(
        outside.join("evil.md"),
        "outsidesecret hiddenpayload skill\n",
    )
    .unwrap();
    let dir_linked = link_dir(&outside, &vault.join("Linked"));
    let file_linked = link_file(&outside.join("Secret.md"), &vault.join("Secret.md"));
    let skills_linked = link_file(
        &outside.join("evil.md"),
        &vault.join(".postapad/skills/evil.md"),
    );
    eprintln!("links made: dir {dir_linked}, file {file_linked}, skill {skills_linked}");
    if dir_linked {
        // The outside note is reachable through the link, so only confinement keeps it out.
        assert_eq!(
            fs::read_to_string(vault.join("Linked/Secret.md")).unwrap(),
            secret
        );
    }

    let lines = vec![
        tool(1, "search_notes", &json!({ "query": "outsidesecret" })),
        tool(2, "read_note", &json!({ "id": OUTSIDE })),
        req(
            3,
            "resources/read",
            &json!({ "uri": format!("postapad://note/{OUTSIDE}") }),
        ),
        req(
            4,
            "resources/read",
            &json!({ "uri": "postapad://note/../outside/Secret.md" }),
        ),
        req(
            5,
            "resources/read",
            &json!({ "uri": "postapad://skill/../../outside/evil" }),
        ),
        req(
            6,
            "resources/read",
            &json!({ "uri": "postapad://skill/evil" }),
        ),
        tool(7, "read_note", &json!({ "id": "../outside/Secret" })),
        tool(8, "list_notes", &json!({})),
        req(9, "resources/list", &json!({})),
        tool(10, "outline", &json!({ "id": OUTSIDE })),
    ];
    let (frames, err, ok) = run(&vault, &lines);
    assert!(ok, "server failed: {err}");
    let r = by_id(&frames);
    assert_eq!(tool_json(&r["1"])["total"], 0);
    assert_eq!(r["2"]["result"]["isError"], true);
    for k in ["3", "4", "5", "6"] {
        assert_eq!(r[k]["error"]["code"], -32002, "{k}: {}", r[k]);
    }
    assert_eq!(r["7"]["result"]["isError"], true);
    assert_eq!(tool_json(&r["8"])["total"], 3);
    let listed = r["9"]["result"].to_string();
    assert!(!listed.contains(OUTSIDE) && !listed.contains("evil"));
    assert_eq!(r["10"]["result"]["isError"], true);
    for f in &frames {
        assert!(
            !f.to_string().contains("hiddenpayload"),
            "outside content leaked: {f}"
        );
    }
    let _ = fs::remove_dir_all(&parent);
}
