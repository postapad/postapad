//! Line-based three-way merge on top of the line diff (twin of `packages/core/src/merge/diff3.ts`).
//! Overlapping different changes are a conflict (`None`), never conflict markers.

use super::diff::{DEFAULT_MAX_EDITS, DiffKind, diff_lines, lines_with_endings};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Side {
    Local,
    Remote,
}

/// Replaces base lines `[start, end)` with `lines`.
struct Hunk<'a> {
    start: usize,
    end: usize,
    lines: Vec<&'a str>,
    side: Side,
}

fn hunks_of<'a>(base: &'a str, other: &'a str, side: Side) -> Vec<Hunk<'a>> {
    let mut out = Vec::new();
    let mut at = 0;
    let mut cur: Option<Hunk<'a>> = None;
    for l in diff_lines(base, other, DEFAULT_MAX_EDITS).lines {
        if l.kind == DiffKind::Same {
            out.extend(cur.take());
            at += 1;
        } else {
            let h = cur.get_or_insert_with(|| Hunk {
                start: at,
                end: at,
                lines: Vec::new(),
                side,
            });
            if l.kind == DiffKind::Del {
                h.end += 1;
                at += 1;
            } else {
                h.lines.push(l.text);
            }
        }
    }
    out.extend(cur);
    out
}

/// The merged text, or `None` when hunks overlap in a way that is not the same change on both
/// sides. Texts are exact (no line-ending normalization).
#[must_use]
pub fn diff3_merge(base: &str, local: &str, remote: &str) -> Option<String> {
    if local == remote {
        return Some(local.to_string());
    }
    if local == base {
        return Some(remote.to_string());
    }
    if remote == base {
        return Some(local.to_string());
    }
    let base_lines = lines_with_endings(base);
    let mut hunks = hunks_of(base, local, Side::Local);
    hunks.extend(hunks_of(base, remote, Side::Remote));
    hunks.sort_by(|a, b| {
        a.start
            .cmp(&b.start)
            .then(a.end.cmp(&b.end))
            .then(a.side.cmp(&b.side))
    });
    let mut out = String::with_capacity(base.len().max(local.len()).max(remote.len()));
    let mut pos = 0;
    let mut i = 0;
    while i < hunks.len() {
        let start = hunks[i].start;
        let mut end = hunks[i].end;
        let mut j = i + 1;
        while j < hunks.len() && (hunks[j].start < end || (hunks[j].start == end && end == start)) {
            end = end.max(hunks[j].end);
            j += 1;
        }
        let cluster = &hunks[i..j];
        let chosen = if cluster.len() == 1 {
            &cluster[0]
        } else {
            let identical = cluster.len() == 2
                && cluster[0].side != cluster[1].side
                && cluster[0].start == cluster[1].start
                && cluster[0].end == cluster[1].end
                && cluster[0].lines == cluster[1].lines;
            if !identical {
                return None;
            }
            &cluster[0]
        };
        for line in &base_lines[pos..chosen.start] {
            out.push_str(line);
        }
        for line in &chosen.lines {
            out.push_str(line);
        }
        pos = chosen.end;
        i = j;
    }
    for line in &base_lines[pos..] {
        out.push_str(line);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disjoint_changes_merge() {
        assert_eq!(
            diff3_merge("a\nb\nc\nd\n", "A\nb\nc\nd\n", "a\nb\nc\nD\n").as_deref(),
            Some("A\nb\nc\nD\n")
        );
    }

    #[test]
    fn crlf_lines_kept_exact() {
        assert_eq!(
            diff3_merge(
                "x\r\ny\r\nz\r\n",
                "x\r\ny\r\nz\r\nlocal\n",
                "remote\r\nx\r\ny\r\nz\r\n"
            )
            .as_deref(),
            Some("remote\r\nx\r\ny\r\nz\r\nlocal\n")
        );
    }

    #[test]
    fn same_line_is_a_conflict_unless_identical() {
        assert_eq!(diff3_merge("a\nb\nc\n", "a\nL\nc\n", "a\nR\nc\n"), None);
        assert_eq!(
            diff3_merge("a\nb\nc\n", "a\nX\nc\nd\n", "a\nX\nc\n").as_deref(),
            Some("a\nX\nc\nd\n")
        );
    }
}
