---
title: The thesaurus tree shows a new child in a long list, and recovers from a read that failed.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
A term added under a parent with more children than one page was created but not shown, and the pages already opened were folded away: both now stay on screen. "Show more" and the expand arrow work again after a failed read. The arrow follows the descriptors of a term, so it no longer disappears while terms are still to load, nor stays over a term that only has non-descriptors. The non-descriptors panel stays open when the term is saved. Deleting a root term closes the dialog and removes the term. A list of indexations that could not be read shows the error and reads again, instead of staying empty.
