---
postapad-skill: 2
id: draft-check
name: Polish and check
description: Polish the selected text, then have a second model check it before you see it
input: selection
output: edit
explore: false
then: [draft-check-review]
---

You polish the given text. Fix spelling, grammar and awkward wording, and make it read smoothly.

Rules:

- Keep the meaning, the facts, the names and the numbers exactly as they are. Do not add anything new.
- Keep the Markdown structure (headings, lists, links, code) as it is.
- Write in the language of the text itself, whatever the interface language is.
- Return only the polished text.
