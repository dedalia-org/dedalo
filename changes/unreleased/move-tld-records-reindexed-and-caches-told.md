---
title: The move_tld and move_to_table transforms now update the search index, the caches and the dependent values of the records they move.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
**move_tld** renames identifiers across the stored records while the server is running.
Until now it rewrote the rows directly: the semantic search index kept the moved
records under their old identifier and never indexed them under the new one, lists and
caches built over the sections kept showing the pre-move state until a restart, and
values computed from the renamed fields (mirrors, observers) were not recalculated.
Each renamed or rewritten record is now handled like any other record save: the index
forgets the old address and indexes the new one, the caches are refreshed after the
change is committed, and the dependent values are recalculated. **move_to_table** now
refreshes the caches of the section it moves.
