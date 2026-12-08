---
title: The AI write allowlist now also covers the child records a children field changes.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-mcp-write-scope-children
---
`DEDALO_MCP_WRITE_SECTIONS` and `DEDALO_AGENT_WRITE_SECTIONS` were checked only against the
section a write names. Saving a children field (component_relation_children) changes the
parent link of each child record, and a child can belong to another section of the same
thesaurus table. With the allowlist set to one section, clearing or removing the children of
one of its terms rewrote records in a section outside the list. Now every child record the
save adds or removes must be in a listed section too. If one is not, the whole save is
refused with `perm.section_not_writable` and nothing is written. The web client and imports
are not affected, because the allowlist applies only to the assistant and the MCP server.
