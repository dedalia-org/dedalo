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
