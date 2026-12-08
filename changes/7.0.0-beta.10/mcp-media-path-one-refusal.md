---
title: The MCP media upload no longer reveals which files exist on the server.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-mcp-media-path-one-refusal
---
When `DEDALO_MCP_MEDIA_IMPORT_DIR` is set, `dedalo_upload_media` can read a file by path from
that directory. Before, a path outside the directory got one answer when the file existed and
another one, which repeated the path, when it did not. A caller could use this to find out
which files exist anywhere on the server. Now a path that is not a readable file inside the
import directory always gets the same "not found" answer, and the answer does not repeat the
path. A path that does not name a location under the import directory is refused before the
server looks at the disk.
