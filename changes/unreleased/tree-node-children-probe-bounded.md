---
title: Opening large thesaurus levels and searching the tree costs much less, and an oversized tree request is refused instead of running unbounded.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-11-request-weight-budget
---
To draw each term's "show children" arrow and its ND button, the tree read every child
of the term, in order, and checked each child twice. A level of a few hundred terms, or
a tree search that opens many terms, therefore read every child of every term shown.
Each term now checks its children once, unordered, and stops as soon as it knows the
answer. This work is also counted against the per-request work limit
(`SERVER_REQUEST_WORK_UNITS`), so a request too large for it is refused with
`request.budget_exceeded`.
