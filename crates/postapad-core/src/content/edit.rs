//! Pure body edit operations (FORMAT.md 6): toggle a checkbox, resolve and unresolve a label.
//! Each changes only the target bytes; everything else stays exact. An index that does not
//! exist, or an op that has nothing to do, returns the input unchanged.

use std::collections::HashSet;

use super::checkboxes::find_checkboxes;
use super::labels::{find_label_matches, note_label_set};
use super::recurrence::recurrence_insert;
use super::stamps::{STAMP_MARK, is_stamp_time};
use crate::format::edit::{EditError, EditErrorReason};
use crate::format::parse::parse_note;
use unicode_normalization::UnicodeNormalization;

/// One replacement in a body: `[from, to)` becomes `insert`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChange {
    pub from: usize,
    pub to: usize,
    pub insert: String,
}

fn change(from: usize, to: usize, insert: &str) -> TextChange {
    TextChange {
        from,
        to,
        insert: insert.to_string(),
    }
}

/// Applies ascending, non-overlapping changes to `text`.
#[must_use]
pub fn apply_changes(text: &str, changes: &[TextChange]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for c in changes {
        out.push_str(&text[at..c.from]);
        out.push_str(&c.insert);
        at = c.to;
    }
    out.push_str(&text[at..]);
    out
}

/// State and stamp of every checkbox and label: the read-back of FORMAT.md 6.4.
struct ItemState {
    checkboxes: Vec<(bool, Option<String>)>,
    labels: Vec<(bool, Option<String>)>,
}

fn snapshot<S: AsRef<str>>(body: &str, label_set: &[S]) -> ItemState {
    ItemState {
        checkboxes: find_checkboxes(body)
            .into_iter()
            .map(|c| (c.checked, c.resolved_at))
            .collect(),
        labels: find_label_matches(body, label_set)
            .into_iter()
            .map(|l| (l.resolved, l.resolved_at))
            .collect(),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Checkbox,
    Label,
}

/// True when `next` reads back as `before` except the target (kind and index) in `want`.
fn reads_back(
    before: &ItemState,
    next: &ItemState,
    kind: Kind,
    index: usize,
    want: &(bool, Option<String>),
) -> bool {
    let same = |b: &[(bool, Option<String>)], a: &[(bool, Option<String>)], target: bool| {
        b.len() == a.len()
            && b.iter().zip(a).enumerate().all(|(i, (b, a))| {
                if target && i == index {
                    a == want
                } else {
                    a == b
                }
            })
    };
    same(&before.checkboxes, &next.checkboxes, kind == Kind::Checkbox)
        && same(&before.labels, &next.labels, kind == Kind::Label)
}

/// Changes that toggle the n-th checkbox of `body`: the state character and, when it reads back,
/// the stamp (FORMAT.md 6.4). `at` is the time to write when checking (`None` or not a time: no
/// stamp); unchecking removes the item's stamp. `label_set` is only used to verify that no label
/// changes.
fn state_changes<S: AsRef<str>>(
    body: &str,
    index: usize,
    at: Option<&str>,
    label_set: &[S],
) -> Vec<TextChange> {
    let items = find_checkboxes(body);
    let Some(item) = items.get(index) else {
        return Vec::new();
    };
    let state = change(
        item.offset,
        item.offset + 1,
        if item.checked { " " } else { "x" },
    );
    let checking = !item.checked;
    let mut stamped: Option<TextChange> = None;
    if let (true, Some(at)) = (checking, at.filter(|a| is_stamp_time(a))) {
        if let Some(left) = &item.leftover {
            stamped = Some(change(left.time_from, left.to, at));
        } else {
            let b = body.as_bytes();
            let mut tail = item.line_end;
            while tail > item.offset + 1 && matches!(b[tail - 1], b' ' | b'\t') {
                tail -= 1;
            }
            if tail == item.line_end {
                let mut n = 0;
                while tail - n > item.offset + 2 && b[tail - n - 1] == b'\\' {
                    n += 1;
                }
                if n % 2 == 1 {
                    // Before the hard-break backslash and the spaces and tabs before it, so that
                    // the stamp starts at the space it writes and unchecking gives back the
                    // original bytes.
                    tail -= 1;
                    while tail > item.offset + 2 && matches!(b[tail - 1], b' ' | b'\t') {
                        tail -= 1;
                    }
                }
            }
            stamped = Some(change(tail, tail, &format!(" {STAMP_MARK} {at}")));
        }
    } else if !checking && let Some(st) = &item.stamp {
        stamped = Some(change(st.from, st.to, ""));
    }
    let Some(stamped) = stamped else {
        return vec![state];
    };
    let changes = vec![state.clone(), stamped];
    let want = (
        checking,
        if checking {
            at.map(str::to_string)
        } else {
            None
        },
    );
    let ok = reads_back(
        &snapshot(body, label_set),
        &snapshot(&apply_changes(body, &changes), label_set),
        Kind::Checkbox,
        index,
        &want,
    );
    if ok { changes } else { vec![state] }
}

/// `state_changes` and, when the checked task is a recurring one (`🔁 every week`, FORMAT.md 6.8)
/// with a due, a new open line above it for the next occurrence, when the result reads back (one
/// more checkbox, the new one open at the target's index, the target checked). `done_at` is when
/// the task was done, the base of a `when done` rule; it is separate from `at` because the stamp
/// may be off (`at` `None`) while the done time is still known. `None` or invalid: `at` is used.
#[must_use]
pub fn toggle_checkbox_changes<S: AsRef<str>>(
    body: &str,
    index: usize,
    at: Option<&str>,
    label_set: &[S],
    done_at: Option<&str>,
) -> Vec<TextChange> {
    let base = state_changes(body, index, at, label_set);
    let items = find_checkboxes(body);
    let Some(item) = items.get(index) else {
        return base;
    };
    if item.checked || base.is_empty() {
        return base;
    }
    let done = done_at
        .filter(|d| is_stamp_time(d))
        .or_else(|| at.filter(|a| is_stamp_time(a)));
    let Some(next) = recurrence_insert(body, item, done) else {
        return base;
    };
    let mut changes = vec![next];
    changes.extend(base.iter().cloned());
    let boxes = find_checkboxes(&apply_changes(body, &changes));
    let ok = boxes.len() == items.len() + 1
        && boxes.get(index).is_some_and(|b| !b.checked)
        && boxes.get(index + 1).is_some_and(|b| b.checked);
    if ok { changes } else { base }
}

/// Writes a space or a lower-case `x` for the n-th checkbox of `body` (and its stamp, see
/// `toggle_checkbox_changes`).
#[must_use]
pub fn toggle_checkbox<S: AsRef<str>>(
    body: &str,
    index: usize,
    at: Option<&str>,
    label_set: &[S],
    done_at: Option<&str>,
) -> String {
    apply_changes(
        body,
        &toggle_checkbox_changes(body, index, at, label_set, done_at),
    )
}

/// Changes that wrap the n-th label in `~~` and, when `at` is a valid time and it reads back, stamp
/// it right after the closing `~~` (a left-over stamp there gets the new time). An already
/// resolved label is left alone (resolving never removes text); an edit that would not read back
/// gives no changes.
#[must_use]
pub fn resolve_label_changes<S: AsRef<str>>(
    body: &str,
    label_set: &[S],
    index: usize,
    at: Option<&str>,
) -> Vec<TextChange> {
    let before = find_label_matches(body, label_set);
    let Some(m) = before.get(index) else {
        return Vec::new();
    };
    if m.resolved {
        return Vec::new();
    }
    let open = change(m.from, m.from, "~~");
    let plain = vec![open.clone(), change(m.to, m.to, "~~")];
    if let Some(at) = at.filter(|a| is_stamp_time(a)) {
        // A stamp after the label is a left-over to refresh, unless it is a checked task's own.
        let left = m.after.as_ref().filter(|a| {
            !find_checkboxes(body)
                .iter()
                .any(|c| c.stamp.as_ref().is_some_and(|s| s.from == a.from))
        });
        let stamped = if let Some(left) = left {
            vec![
                open,
                change(m.to, m.to, "~~"),
                change(left.time_from, left.to, at),
            ]
        } else {
            vec![open, change(m.to, m.to, &format!("~~ {STAMP_MARK} {at}"))]
        };
        let ok = reads_back(
            &snapshot(body, label_set),
            &snapshot(&apply_changes(body, &stamped), label_set),
            Kind::Label,
            index,
            &(true, Some(at.to_string())),
        );
        if ok {
            return stamped;
        }
    }
    // Neighbouring tildes can change how `~~` pairs up. Only write what reads back as this label
    // resolved and every other label unchanged; otherwise leave the text alone.
    let after = find_label_matches(&apply_changes(body, &plain), label_set);
    let ok = after.len() == before.len()
        && after
            .iter()
            .enumerate()
            .all(|(i, a)| a.resolved == (i == index || before[i].resolved));
    if ok { plain } else { Vec::new() }
}

/// Wraps the n-th label in `~~` (see `resolve_label_changes`).
#[must_use]
pub fn resolve_label<S: AsRef<str>>(
    body: &str,
    label_set: &[S],
    index: usize,
    at: Option<&str>,
) -> String {
    apply_changes(body, &resolve_label_changes(body, label_set, index, at))
}

/// Changes that remove a `~~` pair that wraps exactly the n-th label, with the label's stamp when
/// that reads back; anything else gives no changes.
#[must_use]
pub fn unresolve_label_changes<S: AsRef<str>>(
    body: &str,
    label_set: &[S],
    index: usize,
) -> Vec<TextChange> {
    let before = find_label_matches(body, label_set);
    let Some(m) = before.get(index) else {
        return Vec::new();
    };
    let Some((wrap_from, wrap_to)) = m.wrap else {
        return Vec::new();
    };
    let head = change(wrap_from, m.from, "");
    let plain = vec![head.clone(), change(m.to, wrap_to, "")];
    if let Some(st) = &m.stamp {
        let stamped = vec![head, change(m.to, st.to, "")];
        let ok = reads_back(
            &snapshot(body, label_set),
            &snapshot(&apply_changes(body, &stamped), label_set),
            Kind::Label,
            index,
            &(false, None),
        );
        if ok {
            return stamped;
        }
    }
    // Removing the pair can re-pair neighbouring tildes; refuse if any other label changes state.
    let after = find_label_matches(&apply_changes(body, &plain), label_set);
    let ok = after.len() == before.len()
        && after
            .iter()
            .enumerate()
            .all(|(i, a)| i == index || a.resolved == before[i].resolved);
    if ok { plain } else { Vec::new() }
}

/// Removes a `~~` pair that wraps exactly the n-th label (see `unresolve_label_changes`).
#[must_use]
pub fn unresolve_label<S: AsRef<str>>(body: &str, label_set: &[S], index: usize) -> String {
    apply_changes(body, &unresolve_label_changes(body, label_set, index))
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
    rename_label_in(body, from, to, 0, body.len())
}

/// `rename_label` restricted to the labels that start in `[range_from, range_to)` of `body` (for
/// example one line): labels outside the range keep their name, and the read-back check expects
/// exactly that.
#[must_use]
pub fn rename_label_in(
    body: &str,
    from: &str,
    to: &str,
    range_from: usize,
    range_to: usize,
) -> LabelRename {
    let nfc = |s: &str| s.nfc().collect::<String>();
    let in_range = |at: usize| at >= range_from && at < range_to;
    let same = nfc(from) == nfc(to);
    let matches: Vec<_> = if same || !writable_name(to) {
        Vec::new()
    } else {
        find_label_matches(body, &[from])
            .into_iter()
            .filter(|m| in_range(m.from))
            .collect()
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
            let name = if was == from_nfc && in_range(b.from) {
                &to_nfc
            } else {
                &was
            };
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
fn in_note<S: AsRef<str>>(
    text: &str,
    label_set: &[S],
    mut edit: impl FnMut(&str, &[String]) -> String,
) -> Result<String, EditError> {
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
    // The note's label set is the vault's plus its own local labels (FORMAT.md 6.2).
    let set = note_label_set(&note.metadata.known, label_set);
    let next = edit(body, &set);
    if next == body {
        return Ok(text.to_string());
    }
    Ok(format!("{}{}", &text[..text.len() - body.len()], next))
}

/// `toggle_checkbox` on a whole note text; `label_set` is the vault's, the note's local labels
/// are added.
///
/// # Errors
/// A read-only note.
pub fn toggle_note_checkbox<S: AsRef<str>>(
    text: &str,
    index: usize,
    at: Option<&str>,
    label_set: &[S],
    done_at: Option<&str>,
) -> Result<String, EditError> {
    in_note(text, label_set, |b, set| {
        toggle_checkbox(b, index, at, set, done_at)
    })
}

/// `resolve_label` on a whole note text; `label_set` is the vault's, the note's local labels
/// are added.
///
/// # Errors
/// A read-only note.
pub fn resolve_note_label<S: AsRef<str>>(
    text: &str,
    label_set: &[S],
    index: usize,
    at: Option<&str>,
) -> Result<String, EditError> {
    in_note(text, label_set, |b, set| resolve_label(b, set, index, at))
}

/// `unresolve_label` on a whole note text; `label_set` is the vault's, the note's local labels
/// are added.
///
/// # Errors
/// A read-only note.
pub fn unresolve_note_label<S: AsRef<str>>(
    text: &str,
    label_set: &[S],
    index: usize,
) -> Result<String, EditError> {
    in_note(text, label_set, |b, set| unresolve_label(b, set, index))
}

/// `rename_label` on a whole note text.
///
/// # Errors
/// A read-only note.
pub fn rename_note_label(text: &str, from: &str, to: &str) -> Result<LabelRename, EditError> {
    let mut count = 0;
    let next = in_note(text, &[] as &[&str], |b, _| {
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
            assert_eq!(toggle_note_checkbox(&t, 0, None, &SET, None).unwrap(), t);
            assert_eq!(resolve_note_label(&t, &SET, 0, None).unwrap(), t);
            assert_eq!(unresolve_note_label(&t, &SET, 1).unwrap(), t);
            assert_eq!(rename_note_label(&t, "idea", "plan").unwrap().count, 0);
        }
        for code in ["", "code: false\n", "code: \"\"\n", "code: 3\n"] {
            let t = note(code);
            assert_eq!(markdown_body(&parse_note(&t)), "- [ ] [idea] ~~[idea]~~\n");
            assert_eq!(
                toggle_note_checkbox(&t, 0, None, &SET, None).unwrap(),
                t.replacen("[ ]", "[x]", 1)
            );
        }
    }

    #[test]
    fn toggles() {
        assert_eq!(
            toggle_checkbox("- [ ] a\n- [x] b\n", 0, None, &SET, None),
            "- [x] a\n- [x] b\n"
        );
        assert_eq!(
            toggle_checkbox("- [ ] a\n- [X] b\n", 1, None, &SET, None),
            "- [ ] a\n- [ ] b\n"
        );
        assert_eq!(
            toggle_checkbox("- [ ] a\n", 5, None, &SET, None),
            "- [ ] a\n"
        );
    }

    #[test]
    fn resolves_and_unresolves() {
        let r = resolve_label("x [idea] y\n", &SET, 0, None);
        assert_eq!(r, "x ~~[idea]~~ y\n");
        assert_eq!(resolve_label(&r, &SET, 0, None), r);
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
        let e = toggle_note_checkbox("---\npostapad: 9\n---\n- [ ] a\n", 0, None, &SET, None)
            .unwrap_err();
        assert_eq!(e.reason.as_str(), "unsupported-version");
    }
}
