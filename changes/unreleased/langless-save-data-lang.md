---
title: "A save request that names no language is saved in the request's data language, not in the no-language slot."
type: changed
audience: developer
date: 2026-11-27
breaking: false
wc: WC-2026-09-27-bulk-revert-undo-log
---
A `dd_core_api` `save` (or a temporal save) without `source.lang` now speaks the request's data
language: a translatable component is stored, recorded in the history and echoed in
that language, and a transliterable or IRI component writes that language's version instead of
its `lg-nolan` base. Plain non-translatable components and relations still store `lg-nolan`; a
request that names a language, as the browser client always does, is unchanged. API and scripted
callers that relied on the `lg-nolan` default must now send `"lang": "lg-nolan"` explicitly.
