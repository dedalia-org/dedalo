---
title: A related-records list whose search scope is empty or misspelled is refused instead of emptied.
type: fixed
audience: developer
date: 2026-12-16
wc: WC-2026-10-30-observer-external-value-laws
---
An automatic related-records list whose ontology node declares `source.section_to_search` as an
empty list searched nothing, so every save emptied the list. A section or component code with a
typing error in `section_to_search` or `component_to_search` made every save's update fail. Both
are now refused when the node is read, logged and counted under `observers_law_refused`, and the
stored list is left as it is until the node is corrected.
