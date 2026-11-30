---
title: Publication API v2 resolves relations matched on a textual key
type: fixed
audience: developer
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-publication-api-v2-resolve-typed-ids
---
A `resolve_relations` target of the form `table.column` on a textual key, such as a thesaurus `term_id` like `es1_23`, never resolved: the ids were read as numbers and dropped, so the column came back unchanged. Ids are now read as the type of the column they are matched against, so such a column returns the rows it names. Relation ids that are not integers are no longer sent to the database when the match is on `section_id`.
