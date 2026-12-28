---
title: A term lookup no longer keeps a copy of an oversized record id in server memory.
type: fixed
audience: developer
date: 2026-12-17
wc: WC-2026-12-17-section-terms-id-identity
---
`get_section_terms` now reads and caches a record address under its plain number, so a
zero-padded id (`"0007"`) is record 7 and no longer leaves one long cache entry per request
that a later edit of the record would not clear. An id that is not a record address and is
longer than 128 characters is now left out of the answer, like any other malformed entry;
it used to be answered with an empty term.
