---
title: An export separator is limited to 32 characters.
type: security
audience: developer
date: 2026-12-05
wc: WC-2026-12-05-export-separator-bound
---
A request to the export tool could set a column separator of any length, and the export repeated
it once per value, so one request could build a cell of gigabytes and exhaust the server's memory.
A separator sent with the request is now at most 32 characters; a longer one is refused with
`request.invalid_options`. Separators configured in the ontology are not affected.
