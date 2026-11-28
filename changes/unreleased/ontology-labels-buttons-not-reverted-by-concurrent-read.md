---
title: Ontology labels, section buttons and aliases no longer keep an old answer read while an ontology change was being saved.
type: fixed
audience: admin
date: 2026-11-28
---
The same protection now covers the remaining answers the server keeps in memory from
the ontology: element labels and terms, a section's buttons (including the New button
that decides whether a user may create records) and its relations list, and which
element an alias points at with its merged properties. Before, a request reading one of
these while an ontology change was being saved could put the old answer back after the
change, and the server used it until the next ontology change. Such an answer is now
used for that request only and never kept.
