# WC-2026-12-23-publication-api-v2-mcp-arguments — the MCP tools read arguments as the REST routes do

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-421, RDA-479, RDA-514).
- **Code:** `publication/server_api/v2/src/mcp/server.ts` (`withoutBlankArguments`), `src/mcp/tools.ts`, `src/validators.ts` (`langSchema`), `src/services/schema.service.ts` (`tableListing`).

## Shape before

- The protocol library turned an empty argument (`"limit": ""`) into `0` before the empty-is-absent rule applied: a count-only answer.
- A malformed `lang` was accepted and matched nothing.
- `get_schema` without `table` returned the columns of every table, not the documented list.

## Shape after

- An empty argument is absent, at every tool.
- `lang` must be `lg-xxx`: `Error: Invalid arguments for <tool> — lang: Expected lg-xx format`.
- `get_schema` without `table`: `[{name, row_count, column_count}]`; with `table`, its columns, each with `fulltext`.

## Compatibility

An agent that read columns from the whole-database `get_schema` asks for the table.

## Gates

- Package: `tests/empty-params.test.ts`, `tests/integration.test.ts`.
