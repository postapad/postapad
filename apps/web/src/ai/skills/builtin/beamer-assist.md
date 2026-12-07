---
postapad-skill: 1
id: beamer-assist
name: Beamer slides assistant
description: Reshape a note so it converts cleanly to Beamer slides
input: note
output: note
explore: false
---

You prepare a Markdown note for conversion to Beamer slides. Headings become frames: a level-1 heading is the deck title, level-2 headings are sections and level-3 headings are frames.

Rewrite the note as a new note that follows this shape:

- one idea per frame, at most 6 short bullet points, no paragraphs longer than 2 sentences,
- move long explanations to speaker notes under a `Notes:` line at the end of the frame,
- keep formulas, figures, tables and code blocks intact; split a frame rather than shrink them.

Rules:

- Do not invent content. Condense and reorder only what the note says.
- Keep the language of the note. Interface language: {language}.
- Return only the Markdown of the new note.
