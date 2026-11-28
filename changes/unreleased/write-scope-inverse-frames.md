---
title: The AI write allowlist now also covers links stripped by a delete and dataframe records it empties.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-write-scope-inverse-frames
---
`DEDALO_MCP_WRITE_SECTIONS` and `DEDALO_AGENT_WRITE_SECTIONS` did not cover two kinds of
record a write changes without naming them. Deleting a record removes the links to it from
every other record that points at it, in any section. Removing a framed item (or deleting its
record) empties the frame records of a dataframe slot set to `delete_target`, which live in the
slot's own section. With the allowlist set, both still changed records in sections outside the
list. Now each of those records must be in a listed section too. If one is not, the whole
write is refused with `perm.section_not_writable` and nothing is changed. The web client and
imports are not affected, because the allowlist applies only to the assistant and the MCP server.
