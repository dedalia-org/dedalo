---
title: An empty `DEDALO_AGENT_WRITE_SECTIONS=` or `DEDALO_MCP_WRITE_SECTIONS=` now means nothing is writable, as documented; it used to open every section.
type: security
audience: admin
date: 2026-12-11
breaking: false
---
These settings narrow which sections the assistant and the MCP server may write. Left out, they narrow nothing. Written with an empty value — the way an administrator locks writes — they were read as "left out", so every section the user could write stayed writable. An empty value (or `[]`) now allows no section at all. A listed set of sections works as before. See [the assistant's configuration](./administration/ai/assistant/configuration.md).
