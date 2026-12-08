//! `postapad ledger verify <vault>`: verifies the tamper-evident history of a folder vault
//! (docs/LEDGER.md section 6.6). Reads `.postapad/ledger/*.ledger` and `*.head`, the revisions under
//! `.postapad/revisions/` and the notes; writes nothing. Prints the vault report as JSON and exits
//! with 0 when it is `ok`, 1 when it is not, 2 when the vault cannot be read, and 3 when the vault
//! has no history ledger at all (a vault that never recorded one, or whose ledger was deleted: not
//! the same as "intact"; receipts or head files that name a missing ledger also show in the JSON).

use std::path::Path;
use std::process::ExitCode;

use postapad_vault::ReadOnlyVault;

const USAGE: &str =
    "usage: postapad ledger verify [--json] [--receipt <line>]... [--receipts <file>] <vault dir>";

/// Exit code of a vault without any ledger file.
pub const EXIT_NO_LEDGER: u8 = 3;

pub fn run(args: &[String]) -> Result<ExitCode, String> {
    match args.first().map(String::as_str) {
        Some("verify") => verify(&args[1..]),
        _ => Err(USAGE.into()),
    }
}

fn verify(args: &[String]) -> Result<ExitCode, String> {
    let mut compact = false;
    let mut anchors = Vec::new();
    let mut vault = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--json" => compact = true,
            "--receipt" => anchors.push(it.next().ok_or(USAGE)?.trim().to_string()),
            "--receipts" => {
                let path = it.next().ok_or(USAGE)?;
                let text = std::fs::read_to_string(path)
                    .map_err(|e| format!("cannot read {path}: {e}"))?;
                anchors.extend(
                    text.lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .map(str::to_string),
                );
            }
            _ if vault.is_none() && !a.starts_with("--") => vault = Some(a.as_str()),
            _ => return Err(format!("unexpected argument {a}")),
        }
    }
    let vault = vault.ok_or(USAGE)?;
    let mut v =
        ReadOnlyVault::open(Path::new(vault)).map_err(|_| format!("cannot open {vault}"))?;
    v.refresh()
        .map_err(|e| format!("cannot read {vault}: {}", e.message))?;
    let report = v
        .verify_ledgers(&anchors)
        .map_err(|e| format!("cannot read the history of {vault}: {}", e.message))?;
    let json = report.to_json();
    let text = if compact {
        json.to_string()
    } else {
        serde_json::to_string_pretty(&json).unwrap_or_default()
    };
    println!("{text}");
    let summary = if report.ledgers.is_empty() {
        "no history ledger in this vault".to_string()
    } else if report.ok {
        format!("history intact ({} ledger(s))", report.ledgers.len())
    } else {
        format!(
            "history NOT intact: {} broken ledger(s), {} problem(s)",
            report.broken.len(),
            report.problems.len()
                + report
                    .ledgers
                    .iter()
                    .map(|l| l.report.problems.len())
                    .sum::<usize>()
        )
    };
    eprintln!("postapad: {summary}");
    Ok(if report.ledgers.is_empty() {
        ExitCode::from(EXIT_NO_LEDGER)
    } else if report.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    })
}
