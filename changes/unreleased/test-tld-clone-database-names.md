---
title: The test ontology's cloned publication databases get their own names
type: changed
audience: developer
date: 2026-11-30
wc: WC-2026-11-30-test-tld-clone-database-names
---
The suite's `test` ontology clones some shipped publication elements, and each cloned database
kept its source's name, so a clone published into the same database and table as the element it
was copied from. Now that two sections may no longer publish into one table, that refused the
shipped element on the suite database. Every cloned database is now named after its own node,
`<test tipo>_<source name>` (for example `test6884_web_default`), so a clone never shares a table
with its source. Only the suite's fixture changes; an installation receives no test ontology.
