---
title: The index of records pointing at a term no longer shows content from an unrelated record of each section.
type: security
audience: user
date: 2026-12-06
wc: WC-2026-12-06-relation-index-context-seed
---
To build its columns, the "indexed in" list read the first record of every section that pointed
at the term — the lowest-numbered record, which need not point at the term at all and could
belong to another project — and showed its content as an extra row. The columns now come from
one of the records that really point at the term and that the user may read, and no extra row
is shown.
