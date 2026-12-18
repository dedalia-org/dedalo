---
title: Importing RDF no longer creates an empty term when the website could not be reached.
type: fixed
audience: user
date: 2026-12-18
wc: WC-2026-12-18-harvest-foreground-wait-limit
---
When the website of a linked term was busy, did not answer in time at its `.rdf` address, or could not be found, the import created the term with its web address and nothing else, and later imports never completed it. A database error at the wrong moment did the same. The term is now left out and reported as "not fetched — run again", and a later import can still create it complete. A term whose website no longer exists is therefore never linked by the import: add it by hand.
