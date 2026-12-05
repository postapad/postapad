//! Pure body edit operations (FORMAT.md 6): toggle a checkbox, resolve and unresolve a label.
//! Each changes only the target bytes; everything else stays exact. An index that does not
//! exist, or an op that has nothing to do, returns the input unchanged.

use std::collections::HashSet;

use super::checkboxes::find_checkboxes;
use super::labels::find_label_matches;
use crate::format::edit::{EditError, EditErrorReason};
use crate::format::parse::parse_note;
use unicode_normalization::UnicodeNormalization;

/// Writes a space or a lower-case `x` for the n-th checkbox of `body`.
#[must_use]
pub fn toggle_checkbox(body: &str, index: usize) -> String {
    let items = find_checkboxes(body);
    let Some(item) = items.get(index) else {
        return body.to_string();
    };
    let mut out = String::with_capacity(body.len());
    out.push_str(&body[..item.offset]);
    out.push(if item.checked { ' ' } else { 'x' });
    out.push_str(&body[item.offset + 1..]);
    out
}

/// Wraps the n-th label in `~~`; an already resolved label is left alone (resolving never removes
/// text). Neighbouring tildes can change how `~~` pairs up, so the change is only written when it
/// reads back as this label resolved and every other label unchanged.
#[must_use]
pub fn resolve_label<S: AsRef<str>>(body: &str, label_set: &[S], index: usize) -> String {
    let before = find_label_matches(body, label_set);
    let Some(m) = before.get(index) else {
        return body.to_string();
    };
    if m.resolved {
        return body.to_string();
    }
    let next = format!(
        "{}~~{}~~{}",
        &body[..m.from],
        &body[m.from..m.to],
        &body[m.to..]
    );
    let after = find_label_matches(&next, label_set);
    let ok = after.len() == before.len()
        && after
            .iter()
            .enumerate()
            .all(|(i, a)| a.resolved == (i == index || before[i].resolved));
    if ok { next } else { body.to_string() }
}

/// Removes a `~~` pair that wraps exactly the n-th label; anything else is left alone. Removing
/// the pair can re-pair neighbouring tildes; it is refused if any other label changes state.
#[must_use]
pub fn unresolve_label<S: AsRef<str>>(body: &str, label_set: &[S], index: usize) -> String {
    let before = find_label_matches(body, label_set);
    let Some(m) = before.get(index) else {
        return body.to_string();
    };
    let Some((wrap_from, wrap_to)) = m.wrap else {
        return body.to_string();
    };
    let next = format!(
        "{}{}{}",
        &body[..wrap_from],
        &body[m.from..m.to],
        &body[wrap_to..]
    );
    let after = find_label_matches(&next, label_set);
    let ok = after.len() == before.len()
        && after
            .iter()
            .enumerate()
            .all(|(i, a)| i == index || a.resolved == before[i].resolved);
    if ok { next } else { body.to_string() }
}

/// The text after a label rename and how many labels were renamed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelRename {
    pub text: String,
    pub count: usize,
}

/// A name that can be written as `[name]`: not empty, no brackets, no line breaks.
fn writable_name(n: &str) -> bool {
    !n.is_empty() && !n.contains(['[', ']', '\r', '\n'])
}

/// The text of every `[text]` of `body` with no bracket or line break inside: each name a label
/// could have.
fn bracket_texts(body: &str) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    let bytes = body.as_bytes();
    let mut i = 0;
    while let Some(off) = body[i..].find('[') {
        let open = i + off;
        let rest = &bytes[open + 1..];
        match rest
            .iter()
            .position(|b| matches!(b, b'[' | b']' | b'\r' | b'\n'))
        {
            Some(n) if n > 0 && rest[n] == b']' => {
                let text = &body[open + 1..open + 1 + n];
                if seen.insert(text) {
                    out.push(text);
                }
                i = open + 1 + n + 1;
            }
            _ => i = open + 1,
        }
    }
    out
}

/// Renames every `[from]` and `~~[from]~~` label of `body` to `[to]`. Only the name between the
/// brackets is replaced, so a resolved label stays struck through and every other byte stays. The
/// text is left alone (count 0) when both names are the same after NFC, when `to` cannot be written
/// as a label, or when the result would not read back with every bracketed name (as if each were a
/// label) in the same place and state, `from` read as `to`: for example `[to]` is also a link
/// reference definition of the note, or `~~` in `to` would strike other labels through. `[to]`
/// already in the note is fine (the two labels merge).
#[must_use]
pub fn rename_label(body: &str, from: &str, to: &str) -> LabelRename {
    let nfc = |s: &str| s.nfc().collect::<String>();
    let same = nfc(from) == nfc(to);
    let matches = if same || !writable_name(to) {
        Vec::new()
    } else {
        find_label_matches(body, &[from])
    };
    let unchanged = || LabelRename {
        text: body.to_string(),
        count: 0,
    };
    if matches.is_empty() {
        return unchanged();
    }
    let mut next = String::with_capacity(body.len());
    let mut at = 0;
    for m in &matches {
        next.push_str(&body[at..=m.from]);
        next.push_str(to);
        at = m.to - 1;
    }
    next.push_str(&body[at..]);
    let before = find_label_matches(body, &bracket_texts(body));
    let after = find_label_matches(&next, &bracket_texts(&next));
    let (from_nfc, to_nfc) = (nfc(from), nfc(to));
    let ok = after.len() == before.len()
        && after.iter().zip(&before).all(|(a, b)| {
            let was = nfc(&b.name);
            let name = if was == from_nfc { &to_nfc } else { &was };
            a.resolved == b.resolved && nfc(&a.name) == *name
        });
    if ok {
        LabelRename {
            text: next,
            count: matches.len(),
        }
    } else {
        unchanged()
    }
}

/// Applies a body edit to a whole note text; the frontmatter and BOM are never touched. A code
/// note has no checkboxes or labels (FORMAT.md 6), so it is returned unchanged.
fn in_note(text: &str, mut edit: impl FnMut(&str) -> String) -> Result<String, EditError> {
    let note = parse_note(text);
    if let Some(r) = note.read_only {
        return Err(EditError::new(
            EditErrorReason::ReadOnly(r),
            format!("The note is read-only ({}).", r.as_str()),
        ));
    }
    if note.metadata.known.is_code_note() {
        return Ok(text.to_string());
    }
    let body = note.source.body.as_str();
    let next = edit(body);
    if next == body {
        return Ok(text.to_string());
    }
    Ok(format!("{}{}", &text[..text.len() - body.len()], next))
}

/// `toggle_checkbox` on a whole note text.
///
/// # Errors
/// A read-only note.
pub fn toggle_note_checkbox(text: &str, index: usize) -> Result<String, EditError> {
    in_note(text, |b| toggle_checkbox(b, index))
}

/// `resolve_label` on a whole note text.
///
/// # Errors
/// A read-only note.
pub fn resolve_note_label<S: AsRef<str>>(
    text: &str,
    label_set: &[S],
    index: usize,
) -> Result<String, EditError> {
    in_note(text, |b| resolve_label(b, label_set, index))
}

/// `unresolve_label` on a whole note text.
///
/// # Errors
/// A read-only note.
pub fn unresolve_note_label<S: AsRef<str>>(
    text: &str,
    label_set: &[S],
    index: usize,
) -> Result<String, EditError> {
    in_note(text, |b| unresolve_label(b, label_set, index))
}

/// `rename_label` on a whole note text.
///
/// # Errors
/// A read-only note.
pub fn rename_note_label(text: &str, from: &str, to: &str) -> Result<LabelRename, EditError> {
    let mut count = 0;
    let next = in_note(text, |b| {
        let r = rename_label(b, from, to);
        count = r.count;
        r.text
    })?;
    Ok(LabelRename { text: next, count })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SET: [&str; 1] = ["idea"];

    #[test]
    fn code_notes_have_no_markdown_body() {
        use crate::content::markdown_body;
        let note = |code: &str| {
            format!(
                "---\nid: 01JFDG2H4J6K8M0N2P4Q6R8S0T\n{code}postapad: 1\n---\n- [ ] [idea] ~~[idea]~~\n"
            )
        };
        for code in ["code: true\n", "code: python\n"] {
            let t = note(code);
            assert_eq!(markdown_body(&parse_note(&t)), "");
            assert_eq!(toggle_note_checkbox(&t, 0).unwrap(), t);
            assert_eq!(resolve_note_label(&t, &SET, 0).unwrap(), t);
            assert_eq!(unresolve_note_label(&t, &SET, 1).unwrap(), t);
            assert_eq!(rename_note_label(&t, "idea", "plan").unwrap().count, 0);
        }
        for code in ["", "code: false\n", "code: \"\"\n", "code: 3\n"] {
            let t = note(code);
            assert_eq!(markdown_body(&parse_note(&t)), "- [ ] [idea] ~~[idea]~~\n");
            assert_eq!(
                toggle_note_checkbox(&t, 0).unwrap(),
                t.replacen("[ ]", "[x]", 1)
            );
        }
    }

    #[test]
    fn toggles() {
        assert_eq!(
            toggle_checkbox("- [ ] a\n- [x] b\n", 0),
            "- [x] a\n- [x] b\n"
        );
        assert_eq!(
            toggle_checkbox("- [ ] a\n- [X] b\n", 1),
            "- [ ] a\n- [ ] b\n"
        );
        assert_eq!(toggle_checkbox("- [ ] a\n", 5), "- [ ] a\n");
    }

    #[test]
    fn resolves_and_unresolves() {
        let r = resolve_label("x [idea] y\n", &SET, 0);
        assert_eq!(r, "x ~~[idea]~~ y\n");
        assert_eq!(resolve_label(&r, &SET, 0), r);
        assert_eq!(unresolve_label(&r, &SET, 0), "x [idea] y\n");
    }

    #[test]
    fn renames() {
        let r = rename_label("a [idea] ~~[idea]~~ `[idea]`\r\n", "idea", "생각");
        assert_eq!(r.text, "a [생각] ~~[생각]~~ `[idea]`\r\n");
        assert_eq!(r.count, 2);
        assert_eq!(rename_label("[idea]", "idea", "a]").count, 0);
        let merged = rename_label("[a] [b] ~~[b]~~\n", "a", "b");
        assert_eq!(merged.text, "[b] [b] ~~[b]~~\n");
        assert_eq!(merged.count, 1);
        let strike = "~~[b] open, and [a]\n";
        assert_eq!(rename_label(strike, "a", "x~~").count, 0);
        assert_eq!(rename_label(strike, "a", "x~").count, 1);
    }

    #[test]
    fn read_only_refused() {
        let e = toggle_note_checkbox("---\npostapad: 9\n---\n- [ ] a\n", 0).unwrap_err();
        assert_eq!(e.reason.as_str(), "unsupported-version");
    }
}
