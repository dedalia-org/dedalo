---
title: Records changed through the stand-alone MCP server are re-indexed for semantic search.
type: fixed
audience: admin
date: 2026-12-11
---
The stand-alone MCP server (started with `bun run src/ai/mcp/server.ts`) runs as its own process and never set up what the web server sets up for writes. An edit, a removal or a new record made through it was never queued for semantic indexing, so old or removed text stayed searchable, and deleting a record did not remove it from a publication target immediately. It now sets up the same write handling as the web server before it starts.
