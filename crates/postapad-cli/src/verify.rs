//! `postapad verify <dir|zip>`: checks an exported vault and reports every problem.

use std::path::Path;
use std::process::ExitCode;

use serde_json::json;

use crate::analyze::{Problem, Severity, Vault, verify_problems};
use crate::archive::Archive;

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    let mut json_out = false;
    let mut input = None;
    for a in args {
        match a.as_str() {
            "--json" => json_out = true,
            _ if input.is_none() && !a.starts_with("--") => input = Some(a.as_str()),
            _ => return Err(format!("unexpected argument {a}")),
        }
    }
    let input = input.ok_or("usage: postapad verify [--json] <dir|zip>")?;
    let archive = Archive::open(Path::new(input))?;
    let vault = Vault::load(&archive);
    let mut problems = verify_problems(&vault);
    problems.sort_by(|a, b| {
        (&a.path, a.line, a.code, &a.message).cmp(&(&b.path, b.line, b.code, &b.message))
    });
    let errors = problems
        .iter()
        .filter(|p| p.severity == Severity::Error)
        .count();
    let warnings = problems.len() - errors;
    if json_out {
        let list: Vec<_> = problems.iter().map(Problem::to_json).collect();
        println!(
            "{}",
            json!({
                "ok": errors == 0,
                "notes": vault.notes.len(),
                "attachments": vault.attachments.len(),
                "errors": errors,
                "warnings": warnings,
                "problems": list,
            })
        );
    } else {
        for p in &problems {
            let sev = if p.severity == Severity::Error {
                "error"
            } else {
                "warning"
            };
            let place = match (p.path.as_str(), p.line) {
                ("", _) => String::new(),
                (path, Some(l)) => format!(" {path}:{l}:"),
                (path, None) => format!(" {path}:"),
            };
            println!("{sev}[{}]{place} {}", p.code, p.message);
        }
        println!(
            "{}: {} notes, {} attachments, {errors} errors, {warnings} warnings",
            if errors == 0 { "ok" } else { "FAILED" },
            vault.notes.len(),
            vault.attachments.len()
        );
    }
    Ok(if errors == 0 {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    })
}
