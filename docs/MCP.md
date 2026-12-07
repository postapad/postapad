# Postapad MCP server

`postapad mcp` lets an AI assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io) (MCP), such as Claude Code or Claude Desktop, read the notes in a Postapad folder vault. It reads the folder directly, so the Postapad app does not need to be running; it also works while the app has the vault open.

The server is **read-only**: it has no tool that creates, edits, moves or deletes anything, and it writes nothing in the vault folder (no lock, no index, no cache files). It talks only over its standard input and output; it opens no network port.

## Get the `postapad` command

`postapad` is the Postapad command line tool. Until prebuilt binaries are published, build it from this repository with Rust installed:

```
cargo build --release -p postapad-cli
```

The binary is `target/release/postapad` (`postapad.exe` on Windows). Put it on your `PATH`, or use its full path in the commands below.

## Register with Claude Code

```
claude mcp add postapad -- postapad mcp --vault /path/to/your/vault
```

On Windows, for example:

```
claude mcp add postapad -- postapad mcp --vault "C:\Users\me\Documents\Notes"
```

Add `--scope user` after `add` to make it available in every project, not only the current one. `claude mcp list` shows whether the server starts.

## Register with Claude Desktop

Open Settings, Developer, Edit Config (the file is `claude_desktop_config.json`: on Windows in `%APPDATA%\Claude\`, on macOS in `~/Library/Application Support/Claude/`) and add:

```json
{
  "mcpServers": {
    "postapad": {
      "command": "postapad",
      "args": ["mcp", "--vault", "C:\\Users\\me\\Documents\\Notes"]
    }
  }
}
```

Use the full path of the binary as `command` when it is not on your `PATH`. Restart Claude Desktop afterwards.

## What the assistant can do

Every note is identified by the `id` in its frontmatter (a 26-character ULID), not by its title or file name; tools take and return these ids.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `search_notes` | `query`, `limit` (1-100, default 20) | Notes whose title or text contains every word of the query (case-insensitive; `"a phrase"` in double quotes stays together), best matches first, each with a matching line |
| `read_note` | `id` | The note's metadata (title, path, folder, last modified, size) and its full Markdown text |
| `list_notes` | `filter`, `folder`, `sort` (`path` or `modified`), `limit` (1-1000, default 100), `offset` | Notes (id, title, path, folder, last modified), optionally only those whose title or path contains `filter` and that are in `folder` or below it |
| `list_labels` | none | The vault's labels (name, color) with how many notes use each and how many uses are open or resolved |
| `notes_with_label` | `label`, `state` (`any`, `open` or `resolved`), `limit` | The notes that use the label, with open and resolved counts |
| `backlinks` | `id` | Notes that link to or embed the note (`[[id\|text]]`, `[[Title]]`, `![[id]]`), with the line of each link |
| `outline` | `id` | The note's headings: level, text and line number |

Resources:

- `postapad://note/<id>`: the Markdown text of a note (listed for every note, and available as the template `postapad://note/{id}`).
- `postapad://skill/<id>`: the AI skills stored with the vault in `.postapad/skills/<id>.md`, read-only.

What is not visible: notes in the trash, everything else under `.postapad/`, the `attachments` folder, hidden folders such as `.git`, Markdown files without a Postapad `id` in their frontmatter, and anything reached through a symbolic link or junction. Files outside the vault folder are never read.

## Details

- Transport: JSON-RPC 2.0 messages, one per line, on stdin and stdout (MCP stdio transport). Standard output carries only protocol messages; diagnostics go to standard error and never include note text.
- Protocol versions: the server answers `initialize` with the version the client asks for when it is one of `2025-11-25`, `2025-06-18`, `2025-03-26` or `2024-11-05`, and with `2025-11-25` otherwise.
- Freshness: the folder is scanned on first use and rescanned when a request arrives more than 2 seconds after the last scan, so edits made in the app or elsewhere show up. A rescan reads only files whose size or modification time changed.
- Large vaults: note texts are kept in memory (up to 128 MiB) after the first search; beyond that, searches read files again.
- Limits: a hard link inside the vault that points to a file outside it cannot be detected, so do not create one. Renaming the vault folder itself only in letter case (for example `Notes` to `notes`) needs a restart of the server. Only `labels.json` and the `skills` folder are read from `.postapad/`.
- Exit codes: 0 when the client closes the connection, 2 for a usage error, 3 when the vault folder cannot be opened.
