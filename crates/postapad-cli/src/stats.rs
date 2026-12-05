//! `postapad stats <dir|zip>`: counts of what an exported vault holds.

use std::collections::HashSet;
use std::path::Path;
use std::process::ExitCode;

use postapad_core::content::{find_checkboxes, find_label_matches};
use serde_json::json;

use crate::analyze::Vault;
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
    let input = input.ok_or("usage: postapad stats [--json] <dir|zip>")?;
    let archive = Archive::open(Path::new(input))?;
    let vault = Vault::load(&archive);

    let (mut done_stamped, mut done_plain, mut open_boxes) = (0usize, 0usize, 0usize);
    let (mut labels_open, mut labels_resolved) = (0usize, 0usize);
    let mut used_labels = HashSet::new();
    for n in &vault.notes {
        let (Some(parsed), false) = (&n.parsed, n.code) else {
            continue;
        };
        let body = &parsed.source.body;
        for c in find_checkboxes(body) {
            if !c.checked {
                open_boxes += 1;
            } else if c.resolved_at.is_some() {
                done_stamped += 1;
            } else {
                done_plain += 1;
            }
        }
        if !vault.labels.is_empty() {
            for l in find_label_matches(body, &vault.labels) {
                used_labels.insert(l.name.clone());
                if l.resolved {
                    labels_resolved += 1;
                } else {
                    labels_open += 1;
                }
            }
        }
    }
    let links = vault.link_report();
    let groups = vault.groups();
    let note_bytes: u64 = vault.notes.iter().map(|n| n.size).sum();
    let attachment_bytes: u64 = vault.attachments.iter().map(|a| a.size).sum();
    let total = vault.total_bytes();
    let broken = links.broken_links.len() + links.broken_embeds.len();

    if json_out {
        println!(
            "{}",
            json!({
                "notes": vault.notes.len(),
                "groups": groups.len(),
                "labels": {
                    "defined": vault.labels.len(),
                    "used": used_labels.len(),
                    "open": labels_open,
                    "resolved": labels_resolved,
                },
                "checkboxes": {
                    "open": open_boxes,
                    "done": done_stamped + done_plain,
                    "doneWithStamp": done_stamped,
                    "doneWithoutStamp": done_plain,
                },
                "links": {
                    "note": links.note_links,
                    "url": links.url_links,
                    "embeds": links.embeds,
                    "broken": broken,
                    "brokenNote": links.broken_links.len(),
                    "brokenEmbeds": links.broken_embeds.len(),
                },
                "attachments": { "count": vault.attachments.len(), "bytes": attachment_bytes },
                "bytes": { "notes": note_bytes, "attachments": attachment_bytes, "total": total },
            })
        );
    } else {
        println!("notes:        {}", vault.notes.len());
        println!("groups:       {}", groups.len());
        println!(
            "labels:       {} defined, {} open, {} resolved",
            vault.labels.len(),
            labels_open,
            labels_resolved
        );
        println!(
            "checkboxes:   {} open, {} done ({} with a resolve stamp, {} without)",
            open_boxes,
            done_stamped + done_plain,
            done_stamped,
            done_plain
        );
        println!(
            "links:        {} note, {} web, {} embeds, {broken} broken",
            links.note_links, links.url_links, links.embeds
        );
        println!(
            "attachments:  {} ({attachment_bytes} bytes)",
            vault.attachments.len()
        );
        println!("total bytes:  {total}");
    }
    Ok(ExitCode::SUCCESS)
}
