---
title: The checks of the update server, of the ontology server and of the site builder no longer read an endless answer.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A server that kept sending data made the maintenance panel hold all of it in memory. The ontology and site builder checks
now refuse an answer over 1 MB, and the update check keeps only the first part of an error page.
