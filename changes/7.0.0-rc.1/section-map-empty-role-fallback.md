---
title: A section map role declared empty now falls back to the main, thesaurus or relation-list value.
type: fixed
audience: admin
date: 2026-12-20
wc: WC-2026-12-20-section-map-empty-role-fallback
---
When a section map declared a role (for example the term of the thesaurus scope) with an empty value, that empty value was used and the main, thesaurus or relation-list value of the same role was never consulted. An empty value now counts as not declared, so the next scope's value is used, as for a role that is absent.
