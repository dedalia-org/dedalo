---
title: A section's own list always reads from the section itself, and its columns keep the section's mode.
type: fixed
audience: admin
date: 2026-11-27
breaking: false
wc: WC-2026-11-21-implicit-section-node-never-a-column, WC-2026-11-27-implicit-section-ddo-own-mode
---
When a section's list definition (its `section_list`, with no request configuration of its own)
names another section, the list no longer switches to that section: the section is always its
own target, and a virtual section that borrows its real section's list is its own target too.
Before, the list read the section's own columns from the named section and checked their
permissions there, so users could lose columns they are allowed to see. This reverses the
section half of the 7.0.0-beta.9 change "A relation list that names two sections resolves to
the last one"; fields keep that rule. If your ontology names a section in a section's list on
purpose to show another section's records, that list now shows the section's own records.

The columns derived from a section's list also carry the mode the section is shown in (for
example search or thesaurus list) instead of always "list", the same rule that already applied
to columns declared in an explicit request configuration.
