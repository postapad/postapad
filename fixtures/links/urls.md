---
id: 01JFDB3D5E7F9G1H3J5K7M9N1Q
created: 2026-12-05T12:00:00+09:00
updated: 2026-12-05T12:00:00+09:00
postapad: 1
---
Inline: [site](https://example.com/a_(b)) and [mail](mailto:me@example.com "Mail me").
Image: ![logo](https://example.com/logo.png) is never loaded by itself.
Autolinks: <https://example.org/x> and <me@example.org>.
Bare: https://example.net/path?q=1. and www.example.com, (http://example.net/x).
Not openable: [run](javascript:alert(1)) and [file](file:///tmp/x) and [rel](other.md).
Not bare: http://localhost:8080 and xhttps://example.com and `https://example.com`.
Reference: [docs][ref] uses a definition.

[ref]: <https://example.com/docs> "Docs"
