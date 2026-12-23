---
title: The Publication API v2 refuses settings that cannot work.
type: changed
audience: admin
date: 2026-12-23
breaking: true
---
`RATE_LIMIT_RPM=0` refused every request, and an `MCP_PATH` without its first `/`, or with a final one, never answered. The API now stops at start and names the setting. `RATE_LIMIT_RPM`, `DB_POOL_MAX`, `MAX_BODY_SIZE`, `PORT` and `DB_PORT` must be whole numbers from 1, and `MCP_PATH` must start with `/` and not end with one. Before updating, check these lines of the `.env` of your Publication API v2. See [Deployment](./diffusion/publication_api/v2/deployment.md).
