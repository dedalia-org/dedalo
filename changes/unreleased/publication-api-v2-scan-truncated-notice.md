---
title: The Publication API v2 says when a text was too long to search completely.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-scan-truncated-notice
---
Fragments of a very long text, or of an interview with many tapes, could come back empty although the word was there. The answer now carries a notice naming the records not searched to their end, and several terms no longer use up the limit faster than one. Search results now highlight a word written with `+`, a whole phrase and the full word for `word*`, which had no excerpt before.
