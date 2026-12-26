---
title: Importing a record whose code was typed with a trailing space updates it.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-string-equal-ignores-edge-blanks
---
The MARC21, Zotero and RDF imports did not find a record whose code was stored with a space at an end, or was written between apostrophes, and made a second record at each import. Searching a text with `=` now ignores the blanks at the edges of the stored text, and `!=` stays its exact opposite.
