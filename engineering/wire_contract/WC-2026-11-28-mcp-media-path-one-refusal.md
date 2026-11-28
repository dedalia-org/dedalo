# WC-2026-11-28-mcp-media-path-one-refusal — every unreadable `dedalo_upload_media` path answers ONE refusal, no path echo

- **Date:** 2026-11-28 (RC delta audit RCD-31).
- **Decision:** none new — applies the disclosure law (an answer may never tell a caller
  more than it may read) to the `{kind:'path'}` media source. Code:
  `src/ai/mcp/tools/media.ts` (`containedImportFile`, `unreadableImportPath`).
- **Doors:** `dedalo_upload_media` with `source.kind = 'path'` (stdio MCP server and the
  `dd_mcp_api.mcp_proxy` HTTP bridge — both run the same `loadMediaSource`).
- **Shape before:** both sides were `realpathSync`'d BEFORE containment. A missing target
  answered `resource.not_found` "media source.path does not exist: <path>"; an EXISTING
  target outside `DEDALO_MCP_MEDIA_IMPORT_DIR` answered `request.invalid` "… escapes
  DEDALO_MCP_MEDIA_IMPORT_DIR." — a server-filesystem existence oracle that echoed the path.
- **Shape after:** containment is LEXICAL first (`resolve(path)` must lie under
  `resolve(importDir)` by path segment — no filesystem call for a path that does not name
  the drop-box), then both sides are realpath'd (symlink escapes refused) and the target
  must be a regular file. Every failure — missing, traversal, symlinked file or directory
  escaping, a directory, an outside file that exists, an outside alias of the dir — is the
  SAME `resource.not_found` with the fixed sentence "media source.path is not a readable
  file inside the media import directory (DEDALO_MCP_MEDIA_IMPORT_DIR)." Unchanged:
  `mcp.media_path_disabled` (dir unset), `request.invalid` "must be absolute" (input shape,
  no filesystem fact), `mcp.media_too_large` (contained files only).
- **Reason:** the tool is reachable by any `tool_assistant` user over HTTP; its answers
  must not map the server's disk.
- **Gate reconciliation:** no parity fixture covers MCP tools; no re-harvest. Gate:
  `test/unit/mcp_fields_write.test.ts` ("RCD-31: every unreadable path answers ONE
  refusal") — 11 probes, existing/missing pairs, one answer, no echo; segment-boundary
  sibling `<dir>box/` refused. Existing containment leg now expects `resource.not_found`.
