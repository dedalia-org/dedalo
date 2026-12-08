---
title: Two RDF imports linking the same new term at once no longer create duplicate term records.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-rdf-term-claim
---
When two RDF imports ran at the same time (two records citing the same mint, or two background
imports running together) and both linked a term that did not exist yet, each could create its
own record for it. After that, every import that linked the term was refused as ambiguous until
the two records were merged by hand. Each import now reserves the term's identifiers, and the
identifiers it is known by, before it looks the term up. The second import waits for the first
one, then finds and links the record the first one created.
Two imports into the same record at the same time also no longer both add the same in-between
record (a creator, an issuer) for one resource: the second waits and finds the first one's. A
linked term that names an extreme number of equivalent identifiers is now skipped and reported
instead of imported, and a document naming too many of them in all is refused as too large, so
a remote document cannot exhaust the database's lock memory.
