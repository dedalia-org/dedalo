---
title: The assistant and MCP tools refuse what they do not understand instead of ignoring it.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-mcp-whole-question-answered
---
A search with a misspelt or extra part was answered as if that part were not there, so a count could be too
high. It is now refused, naming the part. A field name you share with a field you may not see works in searches.
A plan that links to a record its field does not accept is refused before you confirm it. The assistant can unlink
a child term, and when a field links the same record more than once it must say which link to remove.
A value is stored only where its field can read it: a JSON document whole, a link only in a link field, a file only
in a media field of that section. Anything else is refused, in a plan before you confirm it.
