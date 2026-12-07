# MCP server fixtures

`vault/` is a small invented folder vault read by the `postapad mcp` tests (`crates/postapad-cli/tests/mcp.rs`):
three notes (one in a subfolder with a Korean file name), a label list, one skill, one note in the trash
(never listed or read), a Markdown file without frontmatter (not a note) and an attachment folder.
The tests copy it to a temporary folder before use and check that the server changes nothing.
