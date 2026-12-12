# Exporting a note as Beamer slides

**File > Export as Beamer (.tex)** turns the current note into a LaTeX Beamer file. The conversion is deterministic and runs on your device: the same note and options always give the same `.tex`, whatever the interface language. Compile it with `pdflatex`, `xelatex` or `lualatex` (a Korean note needs the `kotex` package, which the file loads when it finds Hangul).

## Recommended note style

| In the note              | In the slides                                              |
| ------------------------ | ---------------------------------------------------------- |
| note title               | `\title` and a title frame                                 |
| `# Heading`              | `\section`                                                 |
| `## Heading`             | one frame (slide)                                          |
| `### Heading` and deeper | a bold line inside the frame                               |
| text before any `##`     | a frame titled after the section                           |
| lists (nested, numbered) | `itemize` / `enumerate`; `- [ ]` and `- [x]` show boxes    |
| fenced code              | a `[fragile]` frame with `verbatim` (or `lstlisting`)      |
| `> quote`                | `quote`                                                    |
| tables                   | `tabular`                                                  |
| `![[picture.png]]`       | `\includegraphics` of `attachments/picture.png`            |
| `[text](url)`            | `\href`                                                    |
| `$x^2$`, `$$ ... $$`     | math, if it only uses the listed subset (see below)         |
| `[label]`                | small coloured text (or dropped)                           |

Tips: one idea per `##` slide, short bullets, at most about 12 lines per slide, and images on their own line. The frontmatter is ignored. Special characters (`# $ % & ~ _ ^ \ { }`) are escaped outside math and code. Math supports an allow-listed subset: Greek letters, common operators, relations and arrows, \frac \sqrt \sum \prod \int \lim, standard functions (\sin \log ...), \left \right \big sizing, font commands (\mathbb \mathrm \mathbf \mathit \mathcal \text \operatorname), accents (\hat \bar \vec \tilde \dot), spacing (\, \; \! \quad \qquad), \, ^ and _, and the environments matrix, pmatrix, bmatrix, Bmatrix, vmatrix, Vmatrix, cases and aligned. Any other control word or environment, #, % comments, ~, ^^ or unbalanced braces makes the whole math span be written as escaped text instead, as does a span that holds a backtick, an empty `$$ $$`, or is longer than 4000 characters (the same rules the editor uses to decide what is math, see FORMAT.md 6.10; `$5 and $6` is text, and `\$` is a literal dollar sign), so unknown commands (including engine primitives and Lua) never reach the TeX engine. Images must be relative paths without `..` and end in png, jpg, jpeg, pdf or eps; anything else becomes its alt text. In `\href` URLs `%`, `#` and `&` are escaped, `^` becomes `%5E` (percent-encoded), `_` is kept. Put the images next to the `.tex` file in an `attachments/` folder.

## Options

`frameLevel` (default 2), `sectionLevel` (default 1, 0 for none), `title`, `author`, `theme`, `labels` (`color`, `drop` or `text`) with `labelSet`, `maxFrameLines` (split longer frames into "(cont.)" frames), `contLabel`, `codeEnv` (`verbatim` or `lstlisting`), `attachmentDir`, and `standalone` (false gives only the frames). The app uses the defaults with the note's title and your label names.

## Example

```markdown
# Release plan

## Goals

- Ship the editor
  - [x] spell check
  - [ ] export
- Cost: 50% less, $O(n)$ time

## Code

    ```python
    print("hi")
    ```

## 요약

한국어도 그대로 변환됩니다.
```

gives a title frame, a section "Release plan", and frames "Goals", "Code" (fragile) and "요약" (with `\usepackage{kotex}` in the preamble).
