---
title: The in-application assistant can no longer read the server folder reserved for the stand-alone MCP server's imports.
type: security
audience: admin
date: 2026-11-30
---
`DEDALO_MCP_MEDIA_IMPORT_DIR` names a folder a stand-alone MCP client (run by an operator on the
server) may import media files from. The assistant inside the application used the same media
tools, so any user with the assistant could import any file an operator had left there. Now only
the stand-alone MCP server reads that folder; inside the application the media-path import answers
as if the folder were not configured.
