//! Finds the links of a note body (docs/FORMAT.md 6.3): note links, URL links and quotes, and its
//! embeds (6.5).
//! Read-only: never changes text, never fetches anything. Mirrors `links/find.ts`.

use super::syntax::{
    BareUrlMemo, CodeSpans, autolink_at, bare_url_boundary, bare_url_end, inline_destination,
    is_openable_url, note_link_end, parse_embed_kind, parse_note_link_inside, unescape_markdown,
};
use super::{
    Embed, EmbedInside, LinkScan, NoteEmbed, NoteLink, NoteLinkParts, QuoteBlock, UrlLink,
    UrlLinkKind,
    blocks::{embed_block_lines, top_level_blocks},
};
use crate::content::scan::{LineKind, ScannedLine, scan_body};
use crate::format::lines::is_whitespace;

/// Marks the joining `\n` of a run (it has no body offset).
const JOIN: usize = usize::MAX;

/// Inline text scanned as one unit; `offsets[i]` is the body offset of byte `i` of `text`.
struct Run {
    text: String,
    offsets: Vec<usize>,
}

/// Length of `^(?: {0,3}> ?)+` at the start of `s` (one marker when `all` is false).
fn quote_prefix_len(s: &str, all: bool) -> Option<usize> {
    let b = s.as_bytes();
    let mut p = 0;
    loop {
        let spaces = b[p..].iter().take_while(|c| **c == b' ').count();
        if spaces > 3 || b.get(p + spaces) != Some(&b'>') {
            break;
        }
        p += spaces + 1;
        if b.get(p) == Some(&b' ') {
            p += 1;
        }
        if !all {
            break;
        }
    }
    (p > 0).then_some(p)
}

fn is_quote_line(s: &str) -> bool {
    quote_prefix_len(s, false).is_some()
}

/// A link reference definition line `[label]: destination` (the title, if any, is ignored).
fn definition_of(l: &ScannedLine) -> Option<UrlLink> {
    if l.kind != LineKind::Text {
        return None;
    }
    let t = l.text.as_str();
    let b = t.as_bytes();
    let spaces = b.iter().take_while(|c| **c == b' ').count();
    if spaces > 3 || b.get(spaces) != Some(&b'[') {
        return None;
    }
    let label = b[spaces + 1..]
        .iter()
        .take_while(|c| **c != b']' && **c != b'\\')
        .count();
    if label == 0
        || b.get(spaces + 1 + label) != Some(&b']')
        || b.get(spaces + 2 + label) != Some(&b':')
    {
        return None;
    }
    let mut p = spaces + 3 + label;
    while matches!(b.get(p), Some(b' ' | b'\t')) {
        p += 1;
    }
    let raw;
    if b.get(p) == Some(&b'<') {
        let close = t[p + 1..].find('>')? + p + 1;
        if t[p + 1..close].contains('<') {
            return None;
        }
        raw = &t[p + 1..close];
        p = close + 1;
    } else {
        let start = p;
        while p < b.len() && b[p] != b' ' && b[p] != b'\t' {
            p += 1;
        }
        raw = &t[start..p];
        if raw.is_empty() {
            return None;
        }
    }
    Some(url_link(
        UrlLinkKind::Definition,
        l.start + spaces,
        l.start + p,
        unescape_markdown(raw),
        false,
        false,
    ))
}

fn url_link(
    kind: UrlLinkKind,
    from: usize,
    to: usize,
    href: String,
    image: bool,
    email: bool,
) -> UrlLink {
    let url = if kind == UrlLinkKind::Bare && href.starts_with("www.") {
        format!("http://{href}")
    } else if email {
        format!("mailto:{href}")
    } else {
        href.clone()
    };
    let openable = is_openable_url(&url);
    UrlLink {
        from,
        to,
        kind,
        href,
        url,
        image,
        openable,
    }
}

/// Inline runs: consecutive paragraph lines (text and headings, after quote, list and task
/// markers) joined by `\n`, and each table row on its own with every `\|` read as `|` (GFM).
/// Link reference definition lines are not inline text; they are returned separately.
fn build_link_runs(lines: &[ScannedLine]) -> (Vec<Run>, Vec<UrlLink>) {
    fn flush(runs: &mut Vec<Run>, text: &mut String, offsets: &mut Vec<usize>) {
        if !text.is_empty() {
            runs.push(Run {
                text: std::mem::take(text),
                offsets: std::mem::take(offsets),
            });
        }
        text.clear();
        offsets.clear();
    }
    let mut runs = Vec::new();
    let mut definitions = Vec::new();
    let mut text = String::new();
    let mut offsets: Vec<usize> = Vec::new();
    for l in lines {
        if l.kind == LineKind::Table {
            flush(&mut runs, &mut text, &mut offsets);
            let from = quote_prefix_len(&l.text, true).unwrap_or(0);
            let b = l.text.as_bytes();
            for (k, c) in l.text[from..].char_indices() {
                let at = from + k;
                if c == '\\' && b.get(at + 1) == Some(&b'|') {
                    continue;
                }
                text.push(c);
                for n in 0..c.len_utf8() {
                    offsets.push(l.start + at + n);
                }
            }
            flush(&mut runs, &mut text, &mut offsets);
            continue;
        }
        if l.kind != LineKind::Text && l.kind != LineKind::Heading {
            flush(&mut runs, &mut text, &mut offsets);
            continue;
        }
        if let Some(def) = definition_of(l) {
            flush(&mut runs, &mut text, &mut offsets);
            definitions.push(def);
            continue;
        }
        if l.kind == LineKind::Heading || l.list_item {
            flush(&mut runs, &mut text, &mut offsets);
        } else if !text.is_empty() {
            text.push('\n');
            offsets.push(JOIN);
        }
        text.push_str(&l.text[l.inline_from..]);
        offsets.extend((l.inline_from..l.text.len()).map(|k| l.start + k));
        if l.kind == LineKind::Heading {
            flush(&mut runs, &mut text, &mut offsets);
        }
    }
    flush(&mut runs, &mut text, &mut offsets);
    (runs, definitions)
}

struct RunNote {
    from: usize,
    to: usize,
    parts: NoteLinkParts,
}

struct RunEmbed {
    from: usize,
    to: usize,
    name: String,
}

struct RunNoteEmbed {
    from: usize,
    to: usize,
    id: String,
    anchor: Option<String>,
    text: Option<String>,
}

/// What `scan_run` finds in one run.
struct RunScan {
    notes: Vec<RunNote>,
    urls: Vec<RunUrl>,
    embeds: Vec<RunEmbed>,
    note_embeds: Vec<RunNoteEmbed>,
}

struct RunUrl {
    from: usize,
    to: usize,
    kind: UrlLinkKind,
    href: String,
    image: bool,
    email: bool,
}

struct Opener {
    pos: usize,
    image: bool,
}

/// Scans one run left to right. Backslash escapes and code spans are skipped; `<...>` autolinks,
/// `![[...]]` embeds and `[[...]]` note links are taken where they start; `[` / `![` open link text that becomes an
/// inline link when its `]` is followed by a valid `(destination)`. A second pass finds bare
/// URLs outside everything already taken.
fn scan_run(s: &str) -> RunScan {
    let b = s.as_bytes();
    let mut notes: Vec<RunNote> = Vec::new();
    let mut embeds: Vec<RunEmbed> = Vec::new();
    let mut note_embeds: Vec<RunNoteEmbed> = Vec::new();
    let mut urls: Vec<RunUrl> = Vec::new();
    let mut openers: Vec<Opener> = Vec::new();
    // Text openers (not images) below this stack index can no longer start a link.
    let mut dead_below = 0usize;
    let mut code_spans = CodeSpans::new(s);
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'\\' {
            i += 2;
        } else if c == b'`' {
            i = code_spans.end(i);
        } else if c == b'<' {
            if let Some(a) = autolink_at(s, i) {
                urls.push(RunUrl {
                    from: i,
                    to: a.end,
                    kind: UrlLinkKind::Autolink,
                    href: a.href.to_string(),
                    image: false,
                    email: a.email,
                });
                i = a.end;
            } else {
                i += 1;
            }
        } else if c == b'[' && b.get(i + 1) == Some(&b'[') {
            let end = note_link_end(s, i);
            let parts = end.and_then(|e| parse_note_link_inside(&s[i + 2..e - 2]));
            if let (Some(parts), Some(end)) = (parts, end) {
                notes.push(RunNote {
                    from: i,
                    to: end,
                    parts,
                });
                i = end;
            } else {
                openers.push(Opener {
                    pos: i,
                    image: false,
                });
                i += 1;
            }
        } else if c == b'!' && b.get(i + 1) == Some(&b'[') && b.get(i + 2) == Some(&b'[') {
            // `![[...]]` is an embed, never a note link: a note embed (id target) or an attachment
            // embed. Otherwise the `!` is text.
            let end = note_link_end(s, i + 1);
            let kind = end.and_then(|e| parse_embed_kind(&s[i + 3..e - 2]));
            match (kind, end) {
                (Some(EmbedInside::Note { id, anchor, text }), Some(end)) => {
                    note_embeds.push(RunNoteEmbed {
                        from: i,
                        to: end,
                        id,
                        anchor,
                        text,
                    });
                    i = end;
                }
                (Some(EmbedInside::Attachment(name)), Some(end)) => {
                    embeds.push(RunEmbed {
                        from: i,
                        to: end,
                        name,
                    });
                    i = end;
                }
                _ => i += 1,
            }
        } else if c == b'!' && b.get(i + 1) == Some(&b'[') {
            openers.push(Opener {
                pos: i + 1,
                image: true,
            });
            i += 2;
        } else if c == b'[' {
            openers.push(Opener {
                pos: i,
                image: false,
            });
            i += 1;
        } else if c == b']' {
            let o = openers.pop();
            let live = o
                .as_ref()
                .is_some_and(|o| o.image || openers.len() >= dead_below);
            dead_below = dead_below.min(openers.len());
            let dest = match &o {
                Some(_) if live && b.get(i + 1) == Some(&b'(') => inline_destination(s, i + 1),
                _ => None,
            };
            if let (Some(o), Some(d)) = (o, dest) {
                urls.push(RunUrl {
                    from: if o.image { o.pos - 1 } else { o.pos },
                    to: d.end,
                    kind: UrlLinkKind::Inline,
                    href: unescape_markdown(d.raw),
                    image: o.image,
                    email: false,
                });
                // Links cannot contain links: earlier `[` openers can no longer form one.
                if !o.image {
                    dead_below = openers.len();
                }
                i = d.end;
            } else {
                i += 1;
            }
        } else {
            i += 1;
        }
    }

    let mut taken: Vec<(usize, usize)> = notes.iter().map(|n| (n.from, n.to)).collect();
    taken.extend(urls.iter().map(|u| (u.from, u.to)));
    taken.extend(embeds.iter().map(|e| (e.from, e.to)));
    taken.extend(note_embeds.iter().map(|e| (e.from, e.to)));
    taken.sort_by_key(|t| t.0);
    let mut t = 0;
    let mut memo = BareUrlMemo::default();
    i = 0;
    while i < b.len() {
        while t < taken.len() && taken[t].1 <= i {
            t += 1;
        }
        let next = taken.get(t).copied();
        if let Some((from, to)) = next
            && from <= i
        {
            i = to;
            continue;
        }
        let c = b[i];
        if c == b'\\' {
            i += 2;
        } else if c == b'`' {
            i = code_spans.end(i);
        } else if matches!(c, b'h' | b'H' | b'w') && bare_url_boundary(s[..i].chars().next_back()) {
            let limit = next.map_or(b.len(), |n| n.0);
            if let Some(end) = bare_url_end(s, i, limit, &mut memo) {
                urls.push(RunUrl {
                    from: i,
                    to: end,
                    kind: UrlLinkKind::Bare,
                    href: s[i..end].to_string(),
                    image: false,
                    email: false,
                });
                i = end;
            } else {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    urls.sort_by_key(|u| u.from);
    RunScan {
        notes,
        urls,
        embeds,
        note_embeds,
    }
}

/// Index of the line containing body offset `at` (lines sorted by start).
fn line_at(lines: &[ScannedLine], at: usize) -> usize {
    lines.partition_point(|l| l.start <= at).saturating_sub(1)
}

/// The quote block a note link starts, if the link is the whole first line of a block quote.
fn quote_of(lines: &[ScannedLine], link: &NoteLink, index: usize) -> Option<QuoteBlock> {
    let n = line_at(lines, link.from);
    let line = &lines[n];
    if line.kind != LineKind::Text {
        return None;
    }
    let prefix = quote_prefix_len(&line.text, true)?;
    if n > 0 && is_quote_line(&lines[n - 1].text) {
        return None;
    }
    // The link is the whole content: only whitespace around it after the quote markers.
    let from = link.from.checked_sub(line.start)?;
    let to = link.to.checked_sub(line.start)?;
    if from < prefix
        || to > line.text.len()
        || !line.text[prefix..from].chars().all(is_whitespace)
        || !line.text[to..].chars().all(is_whitespace)
    {
        return None;
    }
    let mut last = n;
    while last + 1 < lines.len() && is_quote_line(&lines[last + 1].text) {
        last += 1;
    }
    let quoted: Vec<&str> = lines[n + 1..=last]
        .iter()
        .map(|l| &l.text[quote_prefix_len(&l.text, false).unwrap_or(0)..])
        .collect();
    Some(QuoteBlock {
        link: index,
        from: line.start,
        to: lines[last].start + lines[last].text.len(),
        text: quoted.join("\n"),
    })
}

/// True when the embed at body bytes `from..to` is alone on a paragraph line (FORMAT.md 6.5):
/// only spaces and tabs before it, only whitespace after it. `ok` comes from `embed_block_lines`:
/// a lazy continuation line or a setext heading line is not one.
fn is_block_embed(lines: &[ScannedLine], ok: &[bool], from: usize, to: usize) -> bool {
    let n = line_at(lines, from);
    let line = &lines[n];
    if line.kind != LineKind::Text || !ok[n] {
        return false;
    }
    let (Some(a), Some(b)) = (from.checked_sub(line.start), to.checked_sub(line.start)) else {
        return false;
    };
    b <= line.text.len()
        && line.text.as_bytes()[..a]
            .iter()
            .all(|c| matches!(c, b' ' | b'\t'))
        && line.text[b..].chars().all(is_whitespace)
}

/// True when the note embed at body bytes `from..to` is a block note embed (FORMAT.md 6.6).
fn is_block_note_embed(lines: &[ScannedLine], top: &[bool], from: usize, to: usize) -> bool {
    let n = line_at(lines, from);
    let line = &lines[n];
    if line.kind != LineKind::Text || !top[n] {
        return false;
    }
    let (Some(a), Some(b)) = (from.checked_sub(line.start), to.checked_sub(line.start)) else {
        return false;
    };
    b <= line.text.len()
        && a <= 3
        && line.text.as_bytes()[..a]
            .iter()
            .all(|c| matches!(c, b' ' | b'\t'))
        && line.text[b..].chars().all(is_whitespace)
}

/// Every link and embed of a note body in body order (FORMAT.md 6.3, 6.5, 6.6). `body` is the note text after the
/// frontmatter; offsets are byte indices into it. Nothing in code spans, code blocks (also an
/// unclosed fence) or HTML blocks is a link.
#[must_use]
pub fn find_links(body: &str) -> LinkScan {
    if !body
        .bytes()
        .any(|c| matches!(c, b'[' | b'<' | b':' | b'w' | b'W'))
    {
        return LinkScan::default();
    }
    let lines = scan_body(body);
    let (runs, definitions) = build_link_runs(&lines);
    let mut notes: Vec<NoteLink> = Vec::new();
    let mut urls = definitions;
    let mut embeds: Vec<Embed> = Vec::new();
    let mut note_embeds: Vec<NoteEmbed> = Vec::new();
    let mut top: Option<Vec<bool>> = None;
    let mut embed_ok: Option<Vec<bool>> = None;
    for run in &runs {
        let RunScan {
            notes: rn,
            urls: ru,
            embeds: re,
            note_embeds: rne,
        } = scan_run(&run.text);
        let at = |k: usize| run.offsets[k];
        for e in re {
            let (from, to) = (at(e.from), at(e.to - 1) + 1);
            let ok = embed_ok.get_or_insert_with(|| embed_block_lines(&lines));
            embeds.push(Embed {
                from,
                to,
                name: e.name,
                block: is_block_embed(&lines, ok, from, to),
            });
        }
        for e in rne {
            let (from, to) = (at(e.from), at(e.to - 1) + 1);
            let top = top.get_or_insert_with(|| top_level_blocks(&lines).0);
            note_embeds.push(NoteEmbed {
                from,
                to,
                id: e.id,
                anchor: e.anchor,
                text: e.text,
                block: is_block_note_embed(&lines, top, from, to),
            });
        }
        for n in rn {
            notes.push(NoteLink {
                from: at(n.from),
                to: at(n.to - 1) + 1,
                target: n.parts.target,
                anchor: n.parts.anchor,
                text: n.parts.text,
                quote: false,
            });
        }
        for u in ru {
            urls.push(url_link(
                u.kind,
                at(u.from),
                at(u.to - 1) + 1,
                u.href,
                u.image,
                u.email,
            ));
        }
    }
    notes.sort_by_key(|n| n.from);
    urls.sort_by_key(|u| u.from);
    embeds.sort_by_key(|e| e.from);
    note_embeds.sort_by_key(|e| e.from);
    let mut quotes = Vec::new();
    for (index, note) in notes.iter_mut().enumerate() {
        if let Some(q) = quote_of(&lines, note, index) {
            quotes.push(q);
            note.quote = true;
        }
    }
    LinkScan {
        notes,
        urls,
        quotes,
        embeds,
        note_embeds,
    }
}

/// The note links of a body (`find_links(body).notes`).
#[must_use]
pub fn find_note_links(body: &str) -> Vec<NoteLink> {
    find_links(body).notes
}

/// The embeds of a body (`find_links(body).embeds`, FORMAT.md 6.5).
#[must_use]
pub fn find_embeds(body: &str) -> Vec<Embed> {
    if !body.contains("![[") {
        return Vec::new();
    }
    find_links(body).embeds
}

/// The note embeds of a body (`find_links(body).note_embeds`, FORMAT.md 6.6).
#[must_use]
pub fn find_note_embeds(body: &str) -> Vec<NoteEmbed> {
    if !body.contains("![[") {
        return Vec::new();
    }
    find_links(body).note_embeds
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_note_and_url_links() {
        let s = find_links("a [[b|c]] and https://example.com/x.\n");
        assert_eq!(s.notes.len(), 1);
        assert_eq!(s.urls.len(), 1);
        assert_eq!(s.urls[0].href, "https://example.com/x");
    }

    #[test]
    fn quote_block() {
        let s = find_links("> [[ABC]]\n> line one\n> line two\n\ncomment\n");
        assert_eq!(s.quotes.len(), 1);
        assert_eq!(s.quotes[0].text, "line one\nline two");
        assert!(s.notes[0].quote);
    }

    #[test]
    fn long_unbalanced_input_is_fast() {
        let body = "[](".repeat(20_000) + &"(www.".repeat(20_000);
        let _ = find_links(&body);
        let _ = find_links(&"_www.".repeat(30_000));
        let _ = find_links(&"*www.a._/".repeat(30_000));
        let _ = find_links(&("*www.a._(".repeat(30_000) + &")".repeat(30_000)));
        let mut ticks = String::from("[");
        let mut n = 1;
        while ticks.len() < 300_000 {
            ticks.push_str(&"`".repeat(n));
            ticks.push('x');
            n += 1;
        }
        let _ = find_links(&(ticks + &"y".repeat(300_000)));
    }

    #[test]
    fn bare_url_starts_inside_one_run_keep_their_meaning() {
        let hrefs =
            |s: &str| -> Vec<String> { find_links(s).urls.into_iter().map(|u| u.href).collect() };
        assert_eq!(hrefs("_www.x_y_www.b"), ["www.b"]);
        assert_eq!(hrefs("*www.a.b._/*www.c.d"), ["www.c.d"]);
        assert_eq!(hrefs("*www.a.b._))*www.c.d._)."), ["www.c.d"]);
        assert_eq!(hrefs("*www.a.b._)&amp;."), ["www.a.b"]);
        assert_eq!(hrefs("x `` `a` ``` b `` https://a.b"), ["https://a.b"]);
    }
}
