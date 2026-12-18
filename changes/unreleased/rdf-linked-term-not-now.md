---
title: Importing RDF no longer creates an empty term when the website was only busy.
type: fixed
audience: user
date: 2026-12-18
wc: WC-2026-12-18-harvest-foreground-wait-limit
---
Some websites serve a term's data only at its `.rdf` address. If that second request was not answered in time, the import created the linked term with its web address and nothing else, and later imports never completed it. The term is now left out and reported as "not fetched — run again", and a later import can still create it complete.
