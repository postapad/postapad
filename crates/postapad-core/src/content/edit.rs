//! Pure body edit operations (FORMAT.md 6): toggle a checkbox, resolve and unresolve a label.
//! Each changes only the target bytes; everything else stays exact. An index that does not
//! exist, or an op that has nothing to do, returns the input unchanged.

use super::checkboxes::find_checkboxes;
use super::labels::find_label_matches;
use crate::format::edit::{EditError, EditErrorReason};
use crate::format::parse::parse_note;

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

/// Applies a body edit to a whole note text; the frontmatter and BOM are never touched.
fn in_note(text: &str, edit: impl Fn(&str) -> String) -> Result<String, EditError> {
    let note = parse_note(text);
    if let Some(r) = note.read_only {
        return Err(EditError::new(
            EditErrorReason::ReadOnly(r),
            format!("The note is read-only ({}).", r.as_str()),
        ));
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

#[cfg(test)]
mod tests {
    use super::*;

    const SET: [&str; 1] = ["idea"];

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
    fn read_only_refused() {
        let e = toggle_note_checkbox("---\npostapad: 9\n---\n- [ ] a\n", 0).unwrap_err();
        assert_eq!(e.reason.as_str(), "unsupported-version");
    }
}
