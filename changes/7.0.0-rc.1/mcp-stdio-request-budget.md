---
title: The stand-alone MCP server now applies the same per-request work limit as the web API.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-12-11-request-weight-budget
---
Every web request runs under one work limit (`SERVER_REQUEST_WORK_UNITS`): a request that would fan out over too many records, columns or terms is refused before the work starts, with `request.budget_exceeded`. A tool call made through the stand-alone MCP server (`bun run src/ai/mcp/server.ts`) ran without that limit, so one oversized search could tie the process up. Each MCP tool call now has its own limit and is refused the same way.
