# WC-2026-12-18-mcp-tool-door — the MCP tools: maintenance, a bounded `lang`, weighed saves, the declared link type

- **Date:** 2026-12-18 (RC Phase C: RCZ-072, RCZ-070, RCZ-058, RCZ-056, RCZ-176, RCZ-177, RCZ-161).
- **Doors:** the stdio MCP server, the HTTP bridge (`dd_mcp_api`), the change plan's apply and
  the agent loop: all run a tool through `src/ai/mcp/registry.ts` runTool.

## Shape before → after

1. **Maintenance.** A write tool ran over stdio while the server was in maintenance (only the
   HTTP dispatcher asked). Now EVERY tool, read or write, is refused with `auth.maintenance`
   for every account but root, at every door, judged per call before its input is looked at
   (reads: owner ruling 2026-12-18 — stdio follows the HTTP rule). A run of the assistant
   already under way is refused its own two searches and its plan proposal the same way.
2. **`lang`.** Any string of any length → the language-tag grammar of the request side
   (`tool_spec.ts toolLang`); anything else is the tool's ordinary invalid-input answer. A
   search CLAUSE's `lang` is the one exception: it takes the search grammar
   (`toolSearchLang`), which also admits the `all` sentinel.
3. **Saves are weighed.** A tool call could save any number of fields, each rewriting the whole
   row, for a constant charge. Now the values are charged against the request budget before the
   first write; past it: `request.budget_exceeded`, nothing written. `dedalo_find_or_create`
   makes ONE save per (field, language), so N rules on one field leave one history row, not N.
4. **Link type.** `dedalo_portal_link`, `dedalo_set_field` and `dedalo_find_or_create` stored
   every link as `dd151`. Now the stored `type` is the one the component declares
   (`config_relation.relation_type`), as in a save made in the application.
5. **`destructiveHint`** is true on `dedalo_set_field` (mode `replace`) and
   `dedalo_upload_media` (the file replaces the stored one).
6. **stdout** of the stdio server carries JSON-RPC messages only; every log line goes to stderr.
7. `dedalo_upload_media` judges the field before it reads or stages a byte, and leaves nothing
   in the staging area, whatever the outcome.

## Reason

A tool call is a write door like any other: the same closed state, the same bounds, the same
stored shape.

## Fixture interaction (DEC-14b)

None: no parity fixture covers the MCP protocol. Gates: `test/unit/mcp_maintenance_write_gate_native.test.ts`,
`mcp_registry.test.ts`, `mcp_fill_budget_native.test.ts`, `mcp_link_type_native.test.ts`,
`mcp_stdio_stdout_native.test.ts`, `mcp_upload_human_filename_native.test.ts`.
