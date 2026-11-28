---
title: The AI write allowlist now also covers the frame records a duplicate copies.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-write-scope-duplicate-frames
---
Duplicating a record also copies the records its dataframe fields point at, and those records
live in another section. With `DEDALO_MCP_WRITE_SECTIONS` or `DEDALO_AGENT_WRITE_SECTIONS` set
to the record's section only, the assistant or the MCP server could create copies in that
other section. Now each of those sections must be in the list too. If one is not, the duplicate
is refused with `perm.section_not_writable` and nothing is created. The web client and imports
are not affected.
