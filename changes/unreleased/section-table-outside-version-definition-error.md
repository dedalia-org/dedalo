---
title: A section whose ontology names a table outside this version reports a definition error everywhere.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-10-28-section-definition-defects
---
A section that stores its records in a table this version does not use (for example a v6 table
the upgrade never migrated) answered a definition error ("An ontology node definition is
unusable") only on lists and searches. Opening, saving or counting its records failed with an
internal error instead. Every door now gives the same definition error, naming the section and
the table, so the fix is made in the ontology.
