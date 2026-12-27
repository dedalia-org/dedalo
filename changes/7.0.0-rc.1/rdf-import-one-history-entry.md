---
title: RDF import writes each linked field once, so its history no longer balloons
type: fixed
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-rdf-namespace-and-plan-bounds
---
When an RDF import linked many records into one field of a record (for example the creators
of a coin, the broader terms of a thesaurus term, or many identifiers into one IRI field), it saved the field once per link, and each save stored the whole growing list in
Time Machine again: for the largest documents one import could add tens of megabytes of history
to a single field. Each link is still checked on its own, and a refused link is still reported
and skipped without stopping the rest, but the field is now written once at the end. Time Machine
shows one entry for the import's links into that field, and its size grows in proportion to the
number of links. A broader-term link that would make a term its own ancestor, counting the
links the same import makes, is reported and skipped instead of failing the term's whole import.
Reverting the import works as before.
