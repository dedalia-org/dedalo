---
title: Record values in the autocomplete filters and the ontology parser are shown as plain text.
type: security
audience: user
date: 2026-11-28
breaking: false
---
The filter checkboxes of an autocomplete search showed the names of the records they filter by
as live markup, so a record name containing a link or other markup was rendered as that markup
for every user who opened the search. The ontology parser tool did the same with ontology names,
TLDs and typology names. These values are now shown as plain text. A filter whose field holds
rich text keeps its formatting.
