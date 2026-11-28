---
title: The AI write allowlist now also covers the TLD a deleted registry record uninstalls.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-mcp-write-scope-children
---
Deleting a hierarchy or ontology registry record uninstalls the TLD it declares: its row in
the ontology registry, every record of the TLD's node section (`<tld>0`) and its ontology
nodes. With `DEDALO_MCP_WRITE_SECTIONS` or `DEDALO_AGENT_WRITE_SECTIONS` set, an assistant or
MCP delete of such a record checked only the registry section it named, so it also removed
records in sections outside the list. Now the ontology registry and the TLD's node section
must be listed too. If one is missing, the delete is refused with `perm.section_not_writable`
before any teardown row is locked or anything is changed. The web client is not affected,
because the allowlist applies only to the assistant and the MCP server.
