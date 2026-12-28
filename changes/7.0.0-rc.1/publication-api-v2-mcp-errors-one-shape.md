---
title: Every failed call to a Publication API agent tool is marked as an error.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-api-v2-mcp-errors-one-shape
---
Most failures arrived as a normal result whose text began with `Error:`, and a refused argument arrived in another form. Every failure now has `isError: true` and the same readable message. See [MCP server](./diffusion/publication_api/v2/mcp.md).
