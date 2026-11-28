---
title: Every remaining ontology-derived answer the server keeps in memory is now protected from a concurrent ontology change.
type: fixed
audience: admin
date: 2026-11-28
---
The protection the previous fixes gave the core ontology lookups, labels, buttons and
aliases now covers the rest of what the server remembers from the ontology: section
maps, the id and children components of a section, list and dataframe columns, value
separators, datalists and project lists, the menu and thesaurus trees, the permissions
tree, record defaults, the relations list, the installed ontologies, the diffusion map
and its publication targets, identification profiles, thesaurus terms, list columns of
relation lists, grid columns, search relation columns, observer laws, external-service
bindings and fields, image-id siblings and tool-declared targets. Before, a
request reading one of these while an ontology change was being saved could put the old
answer back after the change, and the server kept using it until the next ontology
change. Such an answer is now used for that request only and never kept; the same holds
for an answer read inside a transaction that has not committed yet.
