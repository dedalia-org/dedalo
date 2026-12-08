---
title: An ontology edit is no longer undone in the server's memory by a page that was loading at the same moment.
type: fixed
audience: admin
date: 2026-11-28
---
The server keeps answers derived from the ontology in memory (which real section a
virtual section uses, which section a component belongs to, a section's table and
projects filter, the list of sections) and drops them after every ontology change. A
request reading the ontology while a change was being saved could put the old answer
back after the drop, and the server then used it, for example to accept or refuse a
save, until the next ontology change. An answer read across a change is now used for
that request only and never kept.
