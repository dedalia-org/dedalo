---
title: Publishing a large, heavily cited section no longer grows server memory for the whole run.
type: fixed
audience: admin
date: 2026-11-28
---
A publication run remembered every inverse-relation, relation-index and children list it computed
until the run ended, so publishing a section of hundreds of thousands of records whose records are
cited by many others could exhaust the server's memory and fail on every retry. These lists are
now kept within a fixed bound (entries and total references), oldest first out; a dropped list is
recomputed when needed. Published output is unchanged.
