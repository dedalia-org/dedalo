---
title: Publishing records that cite very many thesaurus terms no longer grows server memory for the whole run.
type: fixed
audience: admin
date: 2026-11-28
---
A publication run also remembered the term, ancestor chain and root-hierarchy lookup of every
distinct thesaurus record it reached until the run ended. These are now kept within the same fixed
bound as the run's other record caches, least recently used first out; a dropped entry is looked up
again when needed. Published output is unchanged.
