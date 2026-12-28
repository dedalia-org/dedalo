---
title: The thesaurus picker no longer reveals how many links a record outside your projects holds.
type: security
audience: user
date: 2026-12-11
wc: WC-2026-08-14-thesaurus-picker-caller-declared
---
When a relation field opens the thesaurus as a picker, the tree shows how many more terms
may still be linked. That count was taken from the record named in the request even when
the record lay outside the user's projects. Now such a record answers exactly like a record
that holds no links, so nothing about it can be learned. Saving still checks the real limit.
