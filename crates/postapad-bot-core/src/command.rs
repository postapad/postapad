//! The command grammar of `docs/INBOX.md` section 6: what a message text means.

use serde_json::{Value, json};

/// Where an `/add` message goes: a group (`None` any, `Some("")` the vault root) and a note title or id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub group: Option<String>,
    pub note: String,
}

impl Target {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({"group": self.group, "note": self.note})
    }
}

/// A notice on a message that was stored as plain text although it started like a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    BadGroup,
    MissingTarget,
}

impl Notice {
    fn name(self) -> &'static str {
        match self {
            Notice::BadGroup => "bad-group",
            Notice::MissingTarget => "missing-target",
        }
    }
}

/// The parse result (section 6.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Plain {
        body: String,
        notice: Option<Notice>,
    },
    Add {
        target: Target,
        body: String,
    },
    New {
        group: Option<String>,
        title: Option<String>,
        body: String,
    },
    /// A reply to one of the bot's messages; `target` comes from that message's code line.
    Reply {
        target: Option<Target>,
        body: String,
    },
    Pair {
        code: Option<String>,
    },
    Unpair {
        arg: Option<String>,
    },
    Help,
    /// `error empty`
    Empty,
}

impl Command {
    /// The JSON form (the `command` of a sealed message, before the host adds `ref`).
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            Command::Plain { body, notice } => {
                let mut v = json!({"kind": "plain", "body": body});
                if let Some(n) = notice {
                    v["notice"] = json!(n.name());
                }
                v
            }
            Command::Add { target, body } => {
                json!({"kind": "add", "target": target.to_json(), "body": body})
            }
            Command::New { group, title, body } => {
                json!({"kind": "new", "group": group, "title": title, "body": body})
            }
            Command::Reply { target, body } => json!({
                "kind": "reply",
                "target": target.as_ref().map(Target::to_json),
                "body": body,
            }),
            Command::Pair { code } => json!({"kind": "pair", "code": code}),
            Command::Unpair { arg } => json!({"kind": "unpair", "arg": arg}),
            Command::Help => json!({"kind": "help"}),
            Command::Empty => json!({"kind": "error", "code": "empty"}),
        }
    }

    /// Whether the message is stored in the queue.
    #[must_use]
    pub fn is_stored(&self) -> bool {
        matches!(
            self,
            Command::Plain { .. }
                | Command::Add { .. }
                | Command::New { .. }
                | Command::Reply { .. }
        )
    }

    /// The canonical line the bot shows for this message, when it has one (section 6.4).
    #[must_use]
    pub fn canonical(&self) -> Option<String> {
        match self {
            Command::Add { target, .. } => canonical_add(target),
            Command::New { group, title, .. } => canonical_new(group.as_deref(), title.as_deref()),
            _ => None,
        }
    }
}

fn is_blank(s: &str) -> bool {
    s.chars().all(char::is_whitespace)
}

fn trim_st(s: &str) -> &str {
    s.trim_matches(|c| c == ' ' || c == '\t')
}

/// A slash followed by a space or a tab, or a trailing slash.
fn has_group_slash(s: &str) -> bool {
    s.ends_with('/') || s.contains("/ ") || s.contains("/\t")
}

/// The canonical `/add` line, or `None` when the note name cannot be written without a group.
#[must_use]
pub fn canonical_add(t: &Target) -> Option<String> {
    match &t.group {
        None => (!has_group_slash(&t.note)).then(|| format!("/add {}", t.note)),
        Some(g) if g.is_empty() => Some(format!("/add / {}", t.note)),
        Some(g) => Some(format!("/add {g}/ {}", t.note)),
    }
}

/// The canonical `/new` line.
#[must_use]
pub fn canonical_new(group: Option<&str>, title: Option<&str>) -> Option<String> {
    Some(match (group, title) {
        (None, None) => "/new".to_owned(),
        (None, Some(t)) if has_group_slash(t) => format!("/new / {t}"),
        (None, Some(t)) => format!("/new {t}"),
        (Some(g), None) => format!("/new {g}/"),
        (Some(g), Some(t)) => format!("/new {g}/ {t}"),
    })
}

/// What the first line of a text says, before the empty-body rules.
enum Header {
    NotCommand,
    Pair(Option<String>),
    Unpair(Option<String>),
    Help,
    Add {
        target: Target,
        body: String,
    },
    New {
        group: Option<String>,
        title: Option<String>,
        body: String,
    },
    Downgrade {
        notice: Notice,
        body: String,
    },
}

const NAMES: [&str; 6] = ["add", "new", "pair", "unpair", "start", "help"];

fn classify(text: &str, bot: &str) -> Header {
    let Some(rest) = text.strip_prefix('/') else {
        return Header::NotCommand;
    };
    let word_len = |s: &str| {
        s.bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count()
    };
    let n = word_len(rest);
    if n == 0 || n > 32 {
        return Header::NotCommand;
    }
    let name = rest[..n].to_ascii_lowercase();
    let mut after = &rest[n..];
    if let Some(r) = after.strip_prefix('@') {
        let b = word_len(r);
        if b == 0 || !r[..b].eq_ignore_ascii_case(bot) {
            return Header::NotCommand;
        }
        after = &r[b..];
    }
    if !(after.is_empty() || after.starts_with([' ', '\t', '\r', '\n']))
        || !NAMES.contains(&name.as_str())
    {
        return Header::NotCommand;
    }
    // `after` runs from the end of the name to the end of the text.
    let (line, body) = match after.find('\n') {
        Some(i) => {
            let line = &after[..i];
            (
                line.strip_suffix('\r').unwrap_or(line),
                after[i + 1..].to_owned(),
            )
        }
        None => (after, String::new()),
    };
    let arg = trim_st(line);
    match name.as_str() {
        "pair" => Header::Pair(normalize_code(arg)),
        "unpair" => Header::Unpair((!arg.is_empty()).then(|| arg.to_owned())),
        "start" | "help" => Header::Help,
        "add" | "new" => {
            let (group, rest) = match split_group(arg) {
                Some(Ok(parts)) => parts,
                Some(Err(())) => {
                    return Header::Downgrade {
                        notice: Notice::BadGroup,
                        body,
                    };
                }
                None => (None, trim_st(arg).to_owned()),
            };
            if name == "add" {
                if rest.is_empty() {
                    return Header::Downgrade {
                        notice: Notice::MissingTarget,
                        body,
                    };
                }
                Header::Add {
                    target: Target { group, note: rest },
                    body,
                }
            } else {
                let group = group.filter(|g| !g.is_empty());
                Header::New {
                    group,
                    title: (!rest.is_empty()).then_some(rest),
                    body,
                }
            }
        }
        _ => Header::NotCommand,
    }
}

/// Splits `group/ rest` (section 6.3). `None`: no group; `Err`: a bad group.
#[allow(clippy::type_complexity)]
fn split_group(arg: &str) -> Option<Result<(Option<String>, String), ()>> {
    let b = arg.as_bytes();
    let idx = (0..b.len())
        .find(|&i| b[i] == b'/' && (i + 1 == b.len() || b[i + 1] == b' ' || b[i + 1] == b'\t'))?;
    let group_text = &arg[..idx];
    let rest = trim_st(&arg[idx + 1..]).to_owned();
    if group_text.is_empty() {
        return Some(Ok((Some(String::new()), rest)));
    }
    let mut segs = Vec::new();
    for s in group_text.split('/') {
        let s = trim_st(s);
        if s.is_empty() || s == "." || s == ".." {
            return Some(Err(()));
        }
        segs.push(s);
    }
    Some(Ok((Some(segs.join("/")), rest)))
}

/// Section 6.6: the pairing code in canonical form, or `None`.
#[must_use]
pub fn normalize_code(arg: &str) -> Option<String> {
    let s: String = arg
        .chars()
        .filter(|c| *c != '-' && *c != ' ')
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            u => u,
        })
        .collect();
    let ok = s.len() == 8
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (c.is_ascii_uppercase() && c != b'U'));
    ok.then_some(s)
}

/// Parses a message text. `reply_code`: `None` is "not a reply to the bot"; `Some(None)` a reply without a
/// code entity; `Some(Some(text))` a reply whose first code entity is `text`.
#[must_use]
pub fn parse(text: &str, reply_code: Option<Option<&str>>, bot_username: &str) -> Command {
    match classify(text, bot_username) {
        Header::NotCommand => {
            if is_blank(text) {
                Command::Empty
            } else if let Some(code) = reply_code {
                Command::Reply {
                    target: code.and_then(|c| reply_target(c, bot_username)),
                    body: text.to_owned(),
                }
            } else {
                Command::Plain {
                    body: text.to_owned(),
                    notice: None,
                }
            }
        }
        Header::Pair(code) => Command::Pair { code },
        Header::Unpair(arg) => Command::Unpair { arg },
        Header::Help => Command::Help,
        Header::Add { target, body } => {
            if is_blank(&body) {
                Command::Empty
            } else {
                Command::Add { target, body }
            }
        }
        Header::New { group, title, body } => {
            if title.is_none() && is_blank(&body) {
                Command::Empty
            } else {
                Command::New { group, title, body }
            }
        }
        Header::Downgrade { notice, body } => {
            if is_blank(&body) {
                Command::Empty
            } else {
                Command::Plain {
                    body,
                    notice: Some(notice),
                }
            }
        }
    }
}

/// Section 6.5: the target named by the code line of the replied message.
fn reply_target(code: &str, bot: &str) -> Option<Target> {
    match classify(code, bot) {
        Header::Add { target, .. } => Some(target),
        Header::New {
            group,
            title: Some(title),
            ..
        } => Some(Target {
            group: Some(group.unwrap_or_default()),
            note: title,
        }),
        _ => None,
    }
}
