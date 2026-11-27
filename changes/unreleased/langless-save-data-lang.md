---
title: "A save request that names no language is saved in the request's data language, not in the no-language slot."
type: changed
audience: developer
date: 2026-11-27
breaking: false
wc: WC-2026-09-27-bulk-revert-undo-log
---
A `dd_core_api` `save` (or a temporal save) without `source.lang` on a translatable component now
speaks the request's data language: the component is stored, recorded in the history, echoed and
logged in that language instead of the `lg-nolan` slot. Every other component is unchanged:
plain non-translatable components, relations, and transliterable or IRI components (which keep
writing their `lg-nolan` base) still speak `lg-nolan`. A request that names a language, as the
browser client always does, is unchanged. API and scripted callers that relied on the `lg-nolan`
default for a translatable component must now send `"lang": "lg-nolan"` explicitly.
