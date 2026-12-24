---
title: Update cache always answers every counter, and a JSON upload refuses the options it cannot honour.
type: fixed
audience: developer
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-media-tools-one-answer-shape
---
`tool_update_cache.update_cache` left six counters out of its answer when the server skipped the whole selection; they are now present, at 0. `tool_upload.process_uploaded_file` into a `component_json` ignored `process_options`: an unknown key or `ocr: true` is now refused with `request.invalid_options`, and the staged file and the value stay as they were.
