---
title: An MCP service account no longer reads backlinks it has no grant on.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-mcp-stdio-request-context
---
With the MCP server run for a least-privilege user (`DEDALO_MCP_USER_ID`), reading a
record in edit mode could list, in its backlink (inverse) and relation-index fields,
records from sections that user may not open and records outside its projects. The
same read in the web client was already limited to what the user may see. Every MCP
tool call now runs with the configured user's own permissions throughout, so the
answer is the same as that user's web session. A global-admin account sees no change.
