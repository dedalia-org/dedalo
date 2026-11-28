# WC-2026-11-28-mcp-stdio-request-context — the stdio MCP server runs every tool call in its service account's request context

- **Date:** 2026-11-28 (RC delta audit RCD-09).
- **Decision:** none new — restores the existing law "the agent reads with the user's
  authority, never more" (WC-2026-09-30-mcp-search-section-grant) on the readers that
  ask the AMBIENT principal. Code: `src/ai/mcp/server.ts` (`runToolCall`:
  `runWithRequestContext({principal: <re-asked service principal>, session: null,
  requestId: 'mcp-stdio-<uuid>', clientIp: ''})` inside the existing request-lang scope).
- **Doors:** every stdio MCP tool; observed on `dedalo_read_record` (edit mode).
- **Shape before:** the per-call body opened a request-LANG scope only. Readers that
  take the principal from the request context (`currentPrincipal()`) — the
  component_inverse emit hook (AUTHZ-05 backlink scoping), relation_index's
  `pointingSectionReadable`, request_config `buildSqoSectionTipoDdos` — saw no
  principal, took it for a system walk and answered UNSCOPED. A least-privilege
  `DEDALO_MCP_USER_ID` read backlinks naming records in 0-grant sections and outside
  its projects; the same read over HTTP was scoped.
- **Shape after:** the ambient principal IS the service principal re-asked for that
  call (`currentServicePrincipal`), so those readers scope exactly as for that
  account's web session. A global-admin/superuser account sees no difference.
- **Reason:** an MCP answer may never carry more than the configured user may read.
- **Gate reconciliation:** no parity fixture covers MCP tools; no re-harvest. Gate:
  `test/unit/mcp_stdio_request_context_native.test.ts` (real McpServer + MCP client;
  zzmcpctx scratch situation: a scoped persona sees only the in-scope owner, the
  superuser control on the same record sees all three).
