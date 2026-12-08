Postapad share bundle
=====================

This ZIP file holds notes shared from Postapad (https://postapad.isaack.dev).

To import it, open Postapad and import this file. Nothing in an existing
note is overwritten: notes you already have are skipped, and a note that
differs from yours is added as a copy.

Without Postapad, unzip it: every note is a plain Markdown (.md) file that
any text editor can open. Folders are note groups.

Contents
- postapad-share.json: the list of files with their sizes and SHA-256 hashes.
- *.md: the notes, byte for byte as they were stored.
- attachments/<note id>/: files attached to a note.
- .postapad/labels.json: the labels the notes use.

For LLMs
- Each .md file is one note: optional YAML frontmatter between two "---"
  lines, then the Markdown body. The frontmatter "id" is the note's
  identity; the file name and the title are not.
- [label] in the body is a label; ~~[label]~~ is a resolved label.
- Note format: https://github.com/postapad/postapad/blob/main/docs/FORMAT.md
- Bundle format: https://github.com/postapad/postapad/blob/main/docs/SHARE.md
