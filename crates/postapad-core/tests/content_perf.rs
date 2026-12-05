//! Adversarial inputs for the content scan (labels, brackets, checkboxes, derived title): each
//! must finish in a time that grows linearly with the text. Budgets are generous (this runs in a
//! debug build on shared CI machines) but a quadratic loop over ~1 MB takes minutes.

use std::time::{Duration, Instant};

use postapad_core::content::{
    derive_title, find_checkboxes, find_labels, rename_label, resolve_label, unresolve_label,
};

const SET: [&str; 2] = ["idea", "x"];
const BUDGET: Duration = Duration::from_millis(10_000);

fn growing_backticks() -> String {
    let mut parts = Vec::new();
    let mut size = 0;
    let mut n = 1;
    while size < 1_000_000 {
        parts.push("`".repeat(n));
        size += n + 1;
        n += 1;
    }
    parts.join(" ")
}

fn cases() -> Vec<(&'static str, String)> {
    vec![
        ("200k open brackets", "[".repeat(200_000)),
        ("200k close brackets", "]".repeat(200_000)),
        ("100k unclosed [a", "[a".repeat(100_000)),
        ("50k ~~[", "~~[".repeat(50_000)),
        (
            "nested brackets around a label",
            format!("{}idea{}", "[".repeat(100_000), "]".repeat(100_000)),
        ),
        (
            "nested label brackets",
            format!("{}{}", "[idea".repeat(100_000), "]".repeat(100_000)),
        ),
        ("reference chains", "[a][".repeat(250_000)),
        (
            "reference chains with definition",
            format!("[a]: http://x\n\n{}", "[a][a][idea]".repeat(80_000)),
        ),
        (
            "nested reference chains",
            format!(
                "[a]: x\n\n{}{}",
                "[a][".repeat(150_000),
                "]".repeat(150_000)
            ),
        ),
        ("many labels", "[idea] ".repeat(150_000)),
        ("many struck labels", "~~[idea]~~ ".repeat(80_000)),
        (
            "struck labels inside one long strike",
            format!("~~ x {}~~", "[idea] ".repeat(100_000)),
        ),
        ("labels in links", "[[idea](u)] ".repeat(80_000)),
        ("unclosed backticks, growing runs", growing_backticks()),
        ("backtick pairs", "`a` ".repeat(250_000)),
        ("unmatched backticks", "` ``` ".repeat(150_000)),
        ("500k tildes", "~".repeat(500_000)),
        ("tilde pairs", "~~a ".repeat(250_000)),
        ("escapes", r"\[".repeat(250_000)),
        (
            "block quote markers",
            format!("{}[idea]", "> ".repeat(300_000)),
        ),
        (
            "list markers",
            format!("{}[ ] [idea]", "- ".repeat(300_000)),
        ),
        ("many task items", "- [ ] [idea] a\n".repeat(60_000)),
        ("many quoted task items", "> - [x] a [x]\n".repeat(60_000)),
        ("nested fences", "```\n~~~\n````\n> ```\n".repeat(50_000)),
        (
            "unclosed fence with brackets",
            format!("```\n{}", "[idea]\n".repeat(150_000)),
        ),
        ("long thematic line", format!("{}x", "- ".repeat(250_000))),
        (
            "long table-like line",
            format!("|{}x\n{}", "-|".repeat(250_000), "-|".repeat(100_000)),
        ),
        ("many short lines", "[idea]\n".repeat(200_000)),
        ("lines joined into one run", "a [idea] ~~b\n".repeat(80_000)),
        ("many reference definitions", "[idea]: x\n".repeat(80_000)),
        ("angle brackets", format!("{}[idea]", "<a ".repeat(100_000))),
        ("long emphasis", format!("{}[idea]", "*a ".repeat(150_000))),
        (
            "heading with trailing spaces",
            format!("# a{}b", " ".repeat(300_000)),
        ),
        (
            "table delimiter with trailing spaces",
            format!("a|b\n|---{}x\n", " ".repeat(300_000)),
        ),
    ]
}

fn time(f: impl FnOnce()) -> Duration {
    let t = Instant::now();
    f();
    t.elapsed()
}

#[test]
fn content_scan_stays_linear_on_adversarial_input() {
    for (name, body) in cases() {
        let d = time(|| {
            std::hint::black_box(find_labels(&body, &SET));
            std::hint::black_box(find_checkboxes(&body));
            std::hint::black_box(derive_title(&body, false));
        });
        assert!(d < BUDGET, "{name}: {d:?}");
    }
}

#[test]
fn label_edits_on_a_large_body() {
    let body = format!("{}\n", "~~[idea]~~ [idea] [x] ".repeat(15_000));
    let d = time(|| {
        std::hint::black_box(resolve_label(&body, &SET, 1, None));
        std::hint::black_box(unresolve_label(&body, &SET, 0));
        std::hint::black_box(rename_label(&body, "idea", "thought"));
    });
    assert!(d < BUDGET, "{d:?}");
}

#[test]
fn derived_title_stays_linear() {
    let growing = (1..=1000)
        .map(|n| "`".repeat(n))
        .collect::<Vec<_>>()
        .join(" ");
    let cases: Vec<(&str, String)> = vec![
        ("backtick run", "`".repeat(50_000)),
        ("growing backtick runs", growing),
        ("unclosed code spans", "` a ``` b ".repeat(20_000)),
        ("open brackets", "[".repeat(100_000)),
        ("open image brackets", "![".repeat(50_000)),
        ("unclosed links", "[a](b ".repeat(30_000)),
        ("unclosed reference links", "[a][b ".repeat(30_000)),
        ("closing brackets only", "[a]".repeat(50_000)),
        ("unclosed bold", "**a ".repeat(50_000)),
        ("unclosed underscore bold", "__a ".repeat(50_000)),
        ("unclosed italics", "*a ".repeat(50_000)),
        ("unclosed underscore italics", "_a ".repeat(50_000)),
        ("star runs", "*".repeat(100_000)),
        ("star and text", "a *b".repeat(50_000)),
        ("tildes", "~~a ".repeat(50_000)),
        ("note links", "[[a".repeat(30_000)),
        ("angle brackets", "<a ".repeat(50_000)),
        ("escapes", r"\*".repeat(50_000)),
        (
            "heading with trailing spaces",
            format!("# a{}b", " ".repeat(100_000)),
        ),
    ];
    for (name, body) in cases {
        let d = time(|| {
            std::hint::black_box(derive_title(&body, false));
        });
        assert!(d < BUDGET, "{name}: {d:?}");
    }
}
