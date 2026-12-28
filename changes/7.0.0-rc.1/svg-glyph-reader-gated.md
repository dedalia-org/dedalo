---
title: A transcription's svg glyphs no longer reveal records the reader cannot open.
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-svg-glyph-reader-gated
---
An svg mark in a text names another record, and its image address is built from that record's own values (its image identifier and folder). In list views those addresses were built for any record a mark named, so a text could display values of records the reader has no access to. A glyph is now drawn only when the reader may read the record it points at; otherwise its image is left empty. On published pages a glyph also needs its record to be published (see the published-texts entry).
