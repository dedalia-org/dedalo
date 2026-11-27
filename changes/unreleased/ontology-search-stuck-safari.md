---
title: Thesaurus and Ontology tree search no longer stops working until reload (Safari).
type: fixed
audience: user
date: 2026-11-27
---
After working with search results (opening terms, opening records in another window), a new
search could do nothing until the page was reloaded, mostly in Safari. Three causes are fixed:
the browser's local storage (IndexedDB) could stop answering and the search waited for it
forever, so it now gives up after 3 seconds and the search runs without it (the Ontology tree no
longer reads it at all); a search started while the previous one was still running was dropped,
and is now run as soon as that one ends; and Enter was ignored after a term editor had been
closed, which it no longer is.
