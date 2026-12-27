---
title: Reordering a term in the thesaurus tree no longer moves other terms.
type: fixed
audience: user
date: 2026-12-18
---
After a search that shows only part of a long level, "Show more" placed the missing terms in the wrong positions, and changing the order number of any term then saved that wrong order for the whole level. Terms now always take their stored position. The order number also counts only the terms that show one: with a non-descriptor in the level, a typed number could leave the term one place off. A term with no order yet stays at the end of its level instead of jumping to the beginning, and "Show more" no longer skips a term after another one was deleted. Escape in the order number now gives up the change instead of saving it. When the answer of the server to a move or a new order is lost, the tree reads the level again and shows what is stored; before, it put the old order back, and the next change could undo the one already saved.
