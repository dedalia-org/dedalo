---
title: An export asked through the API without a selection of records is refused
type: changed
audience: developer
date: 2026-12-23
breaking: true
wc: WC-2026-09-24-tool-export-server-built-artifacts
---

`tool_export` `build_export_artifact` answers `request.invalid_options` when `options.sqo` is absent or is not an object. Before, it exported every record of the section. The export tool always sends the selection, so nothing changes for its users; a script that relied on the old answer must now send one.
