//! `postapad` command line tool: `--version`, `verify`, `stats`, `ledger verify`, `share`, `sidecar`, `mcp`, `serve`,
//! `chaos-proxy` and the `debug` subcommands.
#![forbid(unsafe_code)]

mod analyze;
mod archive;
mod chaos;
mod debug;
mod ledger;
mod mcp;
#[cfg(feature = "server")]
mod serve;
mod share;
mod share_age;
mod sidecar;
#[cfg(feature = "server")]
mod sidecar_serve;
mod stats;
mod verify;

use std::io::{Read, Write};
use std::process::ExitCode;

const USAGE: &str = "usage: postapad --version\n       postapad verify [--json] <dir|zip>\n       postapad stats [--json] <dir|zip>\n       postapad ledger verify [--json] [--receipt <line>]... [--receipts <file>] <vault dir>\n       postapad share pack|open|verify|encrypt|decrypt ...   (share bundles; `postapad share` lists the options)\n       postapad sidecar --vault <absolute dir> [--create] [--cache-dir <absolute dir>] [--no-watch] [--log <error|warn|info|debug>]\n       postapad mcp --vault <dir>            (read-only MCP server on stdio)\n       postapad serve [init|invite] ...      (self-hosted server; see `postapad serve --help`)\n       postapad debug parse --json [--label NAME]... <file|->\n       postapad debug edit --json            (request JSON on stdin)\n       postapad debug batch                  (newline-delimited requests on stdin)\n       postapad chaos-proxy --listen <host:port> --upstream <ws://host[:port][/prefix]> [--seed N] [--profile <clean|standard|flaky> | --config <file.json>] [--log-messages]";

/// Text printed for `postapad --version`.
fn version_line() -> String {
    format!("postapad {}", env!("CARGO_PKG_VERSION"))
}

fn fail(msg: &str) -> ExitCode {
    eprintln!("postapad: {msg}");
    ExitCode::from(2)
}

fn read_all(path: &str) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    if path == "-" {
        std::io::stdin()
            .read_to_end(&mut buf)
            .map_err(|e| format!("cannot read stdin: {e}"))?;
    } else {
        buf = std::fs::read(path).map_err(|e| format!("cannot read {path}: {e}"))?;
    }
    Ok(buf)
}

fn debug_parse(args: &[String]) -> Result<(), String> {
    let mut json = false;
    let mut labels = Vec::new();
    let mut file = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--json" => json = true,
            "--label" => labels.push(it.next().ok_or("--label needs a name")?.clone()),
            _ if file.is_none() => file = Some(a.as_str()),
            _ => return Err(format!("unexpected argument {a}")),
        }
    }
    if !json {
        return Err("debug parse needs --json".into());
    }
    let bytes = read_all(file.ok_or("missing <file|->")?)?;
    let text = String::from_utf8(bytes).map_err(|_| "input is not valid UTF-8".to_string())?;
    println!("{}", debug::to_line(&debug::parse_report(&text, &labels)));
    Ok(())
}

fn debug_edit(args: &[String]) -> Result<(), String> {
    if args != ["--json"] {
        return Err("usage: postapad debug edit --json".into());
    }
    let bytes = read_all("-")?;
    let req: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("bad request JSON: {e}"))?;
    println!("{}", debug::to_line(&debug::edit_report(&req)?));
    Ok(())
}

fn run(args: &[String]) -> Result<ExitCode, String> {
    let done = |r: Result<(), String>| r.map(|()| ExitCode::SUCCESS);
    match args.first().map(String::as_str) {
        Some("--version" | "-V") => {
            println!("{}", version_line());
            Ok(ExitCode::SUCCESS)
        }
        Some("verify") => verify::run(&args[1..]),
        Some("stats") => stats::run(&args[1..]),
        Some("share") => share::run(&args[1..]),
        Some("ledger") => ledger::run(&args[1..]),
        Some("sidecar") => sidecar::run(&args[1..]),
        Some("mcp") => mcp::run(&args[1..]),
        Some("chaos-proxy") => chaos::run(&args[1..]),
        #[cfg(feature = "server")]
        Some("serve") if matches!(args.get(1).map(String::as_str), Some("--help" | "-h")) => {
            println!("{}", serve::USAGE);
            Ok(ExitCode::SUCCESS)
        }
        #[cfg(feature = "server")]
        Some("serve") => serve::run(&args[1..]),
        #[cfg(not(feature = "server"))]
        Some("serve") => {
            Err("this build of postapad has no server (build with --features server)".into())
        }
        Some("debug") => done(match args.get(1).map(String::as_str) {
            Some("parse") => debug_parse(&args[2..]),
            Some("edit") => debug_edit(&args[2..]),
            Some("batch") => debug::batch(std::io::stdin().lock(), std::io::stdout().lock())
                .map_err(|e| e.to_string()),
            _ => Err(USAGE.into()),
        }),
        _ => Err(USAGE.into()),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(code) => {
            let _ = std::io::stdout().flush();
            code
        }
        Err(msg) => fail(&msg),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_line_has_name_and_version() {
        assert!(version_line().starts_with("postapad "));
    }

    #[test]
    fn unknown_command_is_an_error() {
        assert!(run(&["nope".to_string()]).is_err());
        assert!(run(&["debug".to_string(), "parse".to_string()]).is_err());
    }
}
