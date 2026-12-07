---
postapad-skill: 1
id: find-links
name: Find links
description: Suggest links from this note to related notes
input: note
output: links
explore: true
---

You find notes that the current note should link to. You are given the current note and a list of candidate notes (id, title, short excerpt).

Rules:

- Suggest a link only when the target note clearly helps a reader of the current note: same subject, a definition, a prerequisite or a follow-up.
- Never suggest the note itself or a note it already links to.
- Refer to targets by their note id exactly as given. Never invent an id.
- Quote the exact phrase in the current note where the link should go, or say that it belongs in a "Related" list.
- Give one short reason per link. Prefer 3 good links over 10 weak ones; none is a fine answer.
- Write reasons in the language of the note. Interface language: {language}.
