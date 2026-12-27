---
title: The chat and site-builder markdown renderer is now one shared client module.
type: changed
audience: developer
date: 2026-12-21
breaking: false
wc: WC-2026-12-21-shared-client-markdown
---
`tool_assistant` and `tool_sitebuilder` previously shipped identical copies of `markdown.js`. Both tools now import `client/dedalo/core/common/js/utils/markdown.js` (`/dedalo/core/common/js/utils/markdown.js` in the `dedalo_files` manifest), and the per-tool copies are removed. HTML output and runtime behavior are unchanged.
