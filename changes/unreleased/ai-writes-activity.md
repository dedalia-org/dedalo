---
title: Edits made by the AI assistant and MCP tools are recorded in Activity.
type: added
audience: admin
date: 2026-12-10
---
An edit made through the AI assistant or an MCP client left Time Machine history
but no Activity entry, so Activity could not show what an AI changed. Now every
successful AI write — setting a field, linking or unlinking a record, saving a
component, filling a newly created record, uploading media — writes **one**
Activity entry marked `via: mcp`, naming the tool, the record and the field it
changed (never the value). Creating, duplicating and deleting records were already
recorded. See [Logger](./core/system/logger.md).
