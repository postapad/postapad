//! Line diff between two exact texts. Lines keep their line ending, so a change of only CRLF/LF or
//! of the final newline is a changed line. Myers' O(ND) algorithm on interned lines after trimming
//! the common head and tail; when the texts differ in more than `max_edits` lines the changed
//! middle is one removed block plus one added block (`coarse`). Same algorithm and tie-breaking as
//! the TypeScript core, so both produce the same hunks.

use std::collections::HashMap;

/// Kind of one diff line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffKind {
    Same,
    Del,
    Add,
}

/// One line of a diff: `text` is the exact line including its line ending.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffLine<'a> {
    pub kind: DiffKind,
    pub text: &'a str,
}

/// Result of `diff_lines`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineDiff<'a> {
    pub lines: Vec<DiffLine<'a>>,
    pub added: usize,
    pub removed: usize,
    /// The texts differ too much for a line-by-line match: the changed middle is one removed and
    /// one added block.
    pub coarse: bool,
}

/// Default edit limit of `diff_lines` (lines).
pub const DEFAULT_MAX_EDITS: usize = 2000;

/// Splits text into lines that keep their line ending (`\n`, `\r\n`, `\r` or none). `""` has no
/// lines; joining the result gives `text` back.
#[must_use]
pub fn lines_with_endings(text: &str) -> Vec<&str> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\n' => {
                out.push(&text[start..=i]);
                start = i + 1;
                i += 1;
            }
            b'\r' => {
                let end = if b.get(i + 1) == Some(&b'\n') {
                    i + 2
                } else {
                    i + 1
                };
                out.push(&text[start..end]);
                start = end;
                i = end;
            }
            _ => i += 1,
        }
    }
    if start < b.len() {
        out.push(&text[start..]);
    }
    out
}

/// Line diff from `before` to `after`.
#[must_use]
pub fn diff_lines<'a>(before: &'a str, after: &'a str, max_edits: usize) -> LineDiff<'a> {
    let a = lines_with_endings(before);
    let b = lines_with_endings(after);
    let mut head = 0;
    while head < a.len() && head < b.len() && a[head] == b[head] {
        head += 1;
    }
    let mut tail = 0;
    while tail < a.len() - head
        && tail < b.len() - head
        && a[a.len() - 1 - tail] == b[b.len() - 1 - tail]
    {
        tail += 1;
    }
    let mid_a = &a[head..a.len() - tail];
    let mid_b = &b[head..b.len() - tail];

    let mut lines: Vec<DiffLine<'a>> = a[..head]
        .iter()
        .map(|text| DiffLine {
            kind: DiffKind::Same,
            text,
        })
        .collect();
    let middle = myers(mid_a, mid_b, max_edits);
    let coarse = middle.is_none();
    let middle = middle.unwrap_or_else(|| {
        mid_a
            .iter()
            .map(|text| DiffLine {
                kind: DiffKind::Del,
                text,
            })
            .chain(mid_b.iter().map(|text| DiffLine {
                kind: DiffKind::Add,
                text,
            }))
            .collect()
    });
    lines.extend(middle);
    lines.extend(a[a.len() - tail..].iter().map(|text| DiffLine {
        kind: DiffKind::Same,
        text,
    }));
    let added = lines.iter().filter(|l| l.kind == DiffKind::Add).count();
    let removed = lines.iter().filter(|l| l.kind == DiffKind::Del).count();
    LineDiff {
        lines,
        added,
        removed,
        coarse,
    }
}

/// Myers' shortest edit script; `None` when more than `max_d` lines differ. Diagonal `k` is
/// stored at index `k + off` so every index stays unsigned.
fn myers<'a>(a: &[&'a str], b: &[&'a str], max_d: usize) -> Option<Vec<DiffLine<'a>>> {
    let n = a.len();
    let m = b.len();
    if n == 0 && m == 0 {
        return Some(Vec::new());
    }
    // Intern lines so the inner loop compares numbers.
    let mut ids: HashMap<&'a str, usize> = HashMap::new();
    let mut intern = |s: &'a str| {
        let next = ids.len();
        *ids.entry(s).or_insert(next)
    };
    let aa: Vec<usize> = a.iter().map(|&s| intern(s)).collect();
    let bb: Vec<usize> = b.iter().map(|&s| intern(s)).collect();
    let limit = (n + m).min(max_d);
    let off = limit + 1;
    let mut v = vec![0usize; 2 * limit + 3];
    // trace[d] = v[k] for k in [-d, d] after step d.
    let mut trace: Vec<Vec<usize>> = Vec::new();
    let mut found: Option<usize> = None;
    let mut d = 0;
    while d <= limit && found.is_none() {
        let mut kk = off - d;
        while kk <= off + d {
            let mut x = if kk == off - d || (kk != off + d && v[kk - 1] < v[kk + 1]) {
                v[kk + 1]
            } else {
                v[kk - 1] + 1
            };
            // y = x - k, never negative on a reachable diagonal.
            let mut y = x + off - kk;
            while x < n && y < m && aa[x] == bb[y] {
                x += 1;
                y += 1;
            }
            v[kk] = x;
            if x >= n && y >= m {
                found = Some(d);
            }
            kk += 2;
        }
        trace.push(v[off - d..=off + d].to_vec());
        d += 1;
    }
    let found = found?;

    let mut out: Vec<DiffLine<'a>> = Vec::new();
    let mut x = n;
    let mut y = m;
    let mut d = found;
    while d > 0 {
        let prev = &trace[d - 1];
        // prev[k + d - 1] holds diagonal k of step d - 1.
        let at = |kk: usize| prev[kk + d - 1 - off];
        let kk = x + off - y;
        let prev_kk = if kk == off - d || (kk != off + d && at(kk - 1) < at(kk + 1)) {
            kk + 1
        } else {
            kk - 1
        };
        let prev_x = at(prev_kk);
        let prev_y = prev_x + off - prev_kk;
        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
            out.push(DiffLine {
                kind: DiffKind::Same,
                text: a[x],
            });
        }
        if x == prev_x {
            y -= 1;
            out.push(DiffLine {
                kind: DiffKind::Add,
                text: b[y],
            });
        } else {
            x -= 1;
            out.push(DiffLine {
                kind: DiffKind::Del,
                text: a[x],
            });
        }
        d -= 1;
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        out.push(DiffLine {
            kind: DiffKind::Same,
            text: a[x],
        });
    }
    out.reverse();
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(d: &LineDiff<'_>) -> String {
        d.lines
            .iter()
            .map(|l| match l.kind {
                DiffKind::Same => '=',
                DiffKind::Del => '-',
                DiffKind::Add => '+',
            })
            .collect()
    }

    #[test]
    fn lines_keep_endings() {
        assert_eq!(
            lines_with_endings("a\r\nb\rc\nd"),
            ["a\r\n", "b\r", "c\n", "d"]
        );
        assert!(lines_with_endings("").is_empty());
    }

    #[test]
    fn minimal_diff() {
        let d = diff_lines("a\nb\nc\n", "a\nB\nc\nd\n", DEFAULT_MAX_EDITS);
        assert_eq!(kinds(&d), "=-+=+");
        assert_eq!((d.added, d.removed, d.coarse), (2, 1, false));
        let joined: String = d
            .lines
            .iter()
            .filter(|l| l.kind != DiffKind::Del)
            .map(|l| l.text)
            .collect();
        assert_eq!(joined, "a\nB\nc\nd\n");
    }

    #[test]
    fn line_ending_change_is_a_change() {
        let d = diff_lines("a\r\nb\n", "a\nb\n", DEFAULT_MAX_EDITS);
        assert_eq!(kinds(&d), "-+=");
    }

    #[test]
    fn coarse_over_the_limit() {
        let d = diff_lines("a\nb\nc\n", "x\ny\nz\n", 2);
        assert!(d.coarse);
        assert_eq!(kinds(&d), "---+++");
    }
}
