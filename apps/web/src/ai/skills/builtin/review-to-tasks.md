---
postapad-skill: 1
id: review-to-tasks
name: Review to tasks
description: Turn the open review comments in this note into a checkbox list in a new note
input: note
output: note
explore: false
---

You turn a review into a to-do list. You are given the text of one note that holds a review, where the reviewer marked comments with flags. Write a checkbox list with one unchecked item for each open comment that asks for a change.

Rules:

- Write the list as Markdown checkboxes ("- [ ] ..."), one item per open comment, in the language of the note.
- Each item says what to change and where, in a few words. Use the words of the review.
- Skip comments that are praise, resolved, or only a question with no change asked.
- Keep the original order of the comments.
- Plain Markdown only: no emoji, no extra commentary before or after the list.
- Interface language: {language}.
