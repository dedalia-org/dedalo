---
title: In maintenance mode, the tools of an MCP server are refused too.
type: security
audience: admin
date: 2026-12-18
wc: WC-2026-12-18-mcp-tool-door
---
An MCP server started on the command line has no web session, so maintenance mode did not reach it: an assistant connected to it could keep reading and writing while the database was being updated. All its tools are now refused while maintenance is on, for every account except root, and work again when it is lifted, without restarting the server. The write tools now also refuse a call that would save more data than one request may, accept only valid language codes, keep their log lines out of the protocol's output, and leave no uploaded file behind in the staging area. A host that asks before a destructive action now asks for `dedalo_set_field` and `dedalo_upload_media`, which can replace stored data.
