# WC-2026-12-23-publication-api-v2-mcp-errors-one-shape — a failed MCP tool call has `isError` and one message form

- **Date:** 2026-12-23 (RC deep audit phase C2 re-audit: RDA-822, lane M).
- **Code:** `publication/server_api/v2/` `src/mcp/tools.ts`, `src/mcp/server.ts`.

## Shape before

A tool that failed answered a normal result whose text began with `Error: `. An argument the schema refused was answered by the SDK instead: `isError: true` and its own text (`MCP error -32602: Input validation error…`).

## Shape after

Every failed call answers `{ content: [{ type: "text", text: "Error: …" }], isError: true }`. A refused argument reads `Error: Invalid arguments for <tool> — <argument>: <reason>`; an unknown tool, `Error: Unknown tool: <name>`. A successful result has no `isError`.

## Compatibility

A client that looks at the `Error: ` prefix still works, and now sees it for refused arguments too. A client that looks at `isError` now sees every failure.

## Gates

Package: `tests/mcp-bounds.test.ts`.
