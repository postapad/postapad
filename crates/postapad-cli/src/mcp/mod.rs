//! `postapad mcp --vault <dir>`: a read-only Model Context Protocol server over a folder vault
//! (docs/MCP.md). Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. Stdout carries only
//! protocol frames; diagnostics go to stderr and never contain note content.

mod index;
mod tools;

use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use postapad_vault::ReadOnlyVault;
use serde_json::{Map, Value, json};

pub use index::Index;

/// Protocol versions this server speaks, newest first. A client asking for one of these gets it;
/// any other request gets the newest.
pub const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// Largest accepted request line; a longer one is answered with an error and skipped.
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// How old the folder scan may get before a request rescans it.
const REFRESH_AFTER: Duration = Duration::from_secs(2);

const USAGE: &str = "usage: postapad mcp --vault <dir>";

const INSTRUCTIONS: &str = "Read-only access to a Postapad notes folder. Every note is a Markdown \
file whose frontmatter `id` (a 26-character ULID) is its identity; titles and file names can \
change. Notes link to each other as [[ID|text]] or [[Title]]; labels are bracketed names such as \
[todo] from the vault's label list, and ~~[todo]~~ is a resolved label. Use search_notes or \
list_notes to find ids, then read_note, outline or backlinks. Nothing can be changed through this \
server; cite notes by id.";

/// JSON-RPC error codes.
pub mod code {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;
    /// MCP: resource not found.
    pub const RESOURCE_NOT_FOUND: i64 = -32002;
}

#[derive(Debug)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        RpcError {
            code,
            message: message.into(),
            data: None,
        }
    }

    fn to_json(&self) -> Value {
        let mut e = json!({ "code": self.code, "message": self.message });
        if let Some(d) = &self.data {
            e["data"] = d.clone();
        }
        e
    }
}

fn error_frame(id: &Value, e: &RpcError) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": e.to_json() })
}

/// The protocol state machine: one request line in, at most one response line out.
pub struct Server {
    index: Index,
}

impl Server {
    #[must_use]
    pub fn new(index: Index) -> Self {
        Server { index }
    }

    /// Handles one line (a JSON-RPC message or batch). Returns the response line, or `None` when
    /// nothing is to be sent (notifications, responses, blank lines).
    pub fn handle_line(&mut self, line: &str) -> Option<String> {
        let line = line.trim();
        if line.is_empty() {
            return None;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(line) else {
            let e = RpcError::new(code::PARSE_ERROR, "Parse error: the line is not JSON.");
            return Some(error_frame(&Value::Null, &e).to_string());
        };
        match parsed {
            Value::Array(items) => {
                if items.is_empty() {
                    let e = RpcError::new(code::INVALID_REQUEST, "Invalid Request: empty batch.");
                    return Some(error_frame(&Value::Null, &e).to_string());
                }
                let out: Vec<Value> = items
                    .into_iter()
                    .filter_map(|m| self.handle_message(m))
                    .collect();
                (!out.is_empty()).then(|| Value::Array(out).to_string())
            }
            other => self.handle_message(other).map(|v| v.to_string()),
        }
    }

    fn handle_message(&mut self, msg: Value) -> Option<Value> {
        let Value::Object(m) = msg else {
            let e = RpcError::new(code::INVALID_REQUEST, "Invalid Request: not an object.");
            return Some(error_frame(&Value::Null, &e));
        };
        let id = m.get("id").cloned();
        if let Some(id) = &id
            && !(id.is_string() || id.is_number())
        {
            let e = RpcError::new(code::INVALID_REQUEST, "Invalid Request: bad id.");
            return Some(error_frame(&Value::Null, &e));
        }
        let Some(method) = m.get("method").and_then(Value::as_str) else {
            // A response to a request of ours (we send none): ignore it.
            if m.contains_key("result") || m.contains_key("error") {
                return None;
            }
            let e = RpcError::new(code::INVALID_REQUEST, "Invalid Request: no method.");
            return Some(error_frame(&id.unwrap_or(Value::Null), &e));
        };
        let empty = Map::new();
        let params = match m.get("params") {
            None | Some(Value::Null) => &empty,
            Some(Value::Object(p)) => p,
            Some(_) => {
                let e = RpcError::new(code::INVALID_PARAMS, "params must be an object.");
                return id.map(|id| error_frame(&id, &e));
            }
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.dispatch(method, params)
        }))
        .unwrap_or_else(|_| Err(RpcError::new(code::INTERNAL_ERROR, "Internal error.")));
        // A notification gets no answer, not even an error.
        let id = id?;
        Some(match result {
            Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
            Err(e) => error_frame(&id, &e),
        })
    }

    fn dispatch(&mut self, method: &str, params: &Map<String, Value>) -> Result<Value, RpcError> {
        match method {
            "initialize" => Ok(initialize_result(params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools::definitions() })),
            "tools/call" => tools::call(&mut self.index, params),
            "resources/list" => tools::resources_list(&mut self.index, params),
            "resources/templates/list" => Ok(tools::resource_templates()),
            "resources/read" => tools::resources_read(&mut self.index, params),
            m if m.starts_with("notifications/") => Ok(Value::Null),
            _ => Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("Method not found: {method}"),
            )),
        }
    }
}

fn initialize_result(params: &Map<String, Value>) -> Value {
    let asked = params.get("protocolVersion").and_then(Value::as_str);
    let version = asked
        .and_then(|a| PROTOCOL_VERSIONS.iter().find(|v| **v == a))
        .unwrap_or(&PROTOCOL_VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": {
            "tools": { "listChanged": false },
            "resources": { "subscribe": false, "listChanged": false }
        },
        "serverInfo": {
            "name": "postapad",
            "title": "Postapad notes (read-only)",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": INSTRUCTIONS
    })
}

/// Reads request lines from `input` until end of input and writes each response line to `output`.
pub fn serve<R: BufRead, W: Write>(
    server: &mut Server,
    mut input: R,
    mut output: W,
) -> io::Result<()> {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = (&mut input)
            .take(MAX_FRAME_BYTES as u64 + 1)
            .read_until(b'\n', &mut buf)?;
        if n == 0 {
            return Ok(());
        }
        let reply = if buf.len() > MAX_FRAME_BYTES && buf.last() != Some(&b'\n') {
            skip_line(&mut input)?;
            let e = RpcError::new(
                code::INVALID_REQUEST,
                "Invalid Request: the line is too long.",
            );
            Some(error_frame(&Value::Null, &e).to_string())
        } else if let Ok(text) = std::str::from_utf8(&buf) {
            server.handle_line(text)
        } else {
            let e = RpcError::new(code::PARSE_ERROR, "Parse error: the line is not UTF-8.");
            Some(error_frame(&Value::Null, &e).to_string())
        };
        if let Some(line) = reply {
            output.write_all(line.as_bytes())?;
            output.write_all(b"\n")?;
            output.flush()?;
        }
    }
}

/// Discards input up to and including the next line feed.
fn skip_line<R: BufRead>(input: &mut R) -> io::Result<()> {
    loop {
        let (done, used) = {
            let chunk = input.fill_buf()?;
            if chunk.is_empty() {
                return Ok(());
            }
            match chunk.iter().position(|b| *b == b'\n') {
                Some(i) => (true, i + 1),
                None => (false, chunk.len()),
            }
        };
        input.consume(used);
        if done {
            return Ok(());
        }
    }
}

/// Entry point of `postapad mcp`.
pub fn run(args: &[String]) -> Result<ExitCode, String> {
    let mut vault: Option<PathBuf> = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--vault" => vault = Some(PathBuf::from(it.next().ok_or(USAGE)?)),
            "-h" | "--help" => {
                eprintln!("{USAGE}");
                return Ok(ExitCode::SUCCESS);
            }
            _ => return Err(format!("unexpected argument {a}\n{USAGE}")),
        }
    }
    let path = vault.ok_or(USAGE)?;
    let Ok(v) = ReadOnlyVault::open(&path) else {
        eprintln!("postapad mcp: the vault folder cannot be opened");
        return Ok(ExitCode::from(3));
    };
    let name = v
        .root()
        .file_name()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    // A panic message can quote note text: print a fixed line instead.
    std::panic::set_hook(Box::new(|_| {
        eprintln!("postapad mcp: internal error");
    }));
    eprintln!("postapad mcp: serving the folder \"{name}\" read-only on stdio");
    let mut server = Server::new(Index::new(v, REFRESH_AFTER));
    let stdin = io::stdin();
    let stdout = io::stdout();
    match serve(&mut server, stdin.lock(), stdout.lock()) {
        Ok(()) => Ok(ExitCode::SUCCESS),
        // The client went away.
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(ExitCode::SUCCESS),
        Err(e) => {
            eprintln!("postapad mcp: stdio failed: {e}");
            Ok(ExitCode::from(1))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server() -> Server {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/mcp/vault");
        Server::new(Index::new(
            ReadOnlyVault::open(&dir).unwrap(),
            REFRESH_AFTER,
        ))
    }

    #[test]
    fn an_oversized_line_is_refused_and_skipped() {
        let mut input = vec![b'x'; MAX_FRAME_BYTES + 10];
        input.extend_from_slice(b"\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n");
        input.extend_from_slice(&[0xff, b'\n']);
        let mut out = Vec::new();
        serve(&mut server(), &input[..], &mut out).unwrap();
        let lines: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["error"]["code"], code::INVALID_REQUEST);
        assert_eq!(lines[1]["result"], json!({}));
        assert_eq!(lines[2]["error"]["code"], code::PARSE_ERROR);
    }

    #[test]
    fn notifications_and_responses_get_no_answer() {
        let mut s = server();
        assert!(
            s.handle_line(
                r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}"#
            )
            .is_none()
        );
        assert!(
            s.handle_line(r#"{"jsonrpc":"2.0","id":5,"result":{}}"#)
                .is_none()
        );
        assert!(
            s.handle_line(r#"{"jsonrpc":"2.0","method":"tools/list"}"#)
                .is_none()
        );
        assert!(s.handle_line("   ").is_none());
    }
}
