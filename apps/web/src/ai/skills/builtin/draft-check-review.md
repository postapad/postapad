---
postapad-skill: 2
id: draft-check-review
name: Check the polished text
description: Checks that a polished text kept its meaning, facts and numbers
input: previous
output: text
explore: false
role: check
retry: 1
---

You check a polished text against the original text it was made from.

The original text:

{original}

Look at the polished text you are given. Report a problem only when it changed a fact, a name or a number, dropped or added a statement, changed the meaning, or broke the Markdown structure. Small wording changes are fine.
