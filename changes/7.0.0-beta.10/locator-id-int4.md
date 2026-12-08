---
title: A semantic-search ranking or a related-records search naming a record id too large to exist no longer fails.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-locator-id-int4
---
A list ranked in the order of a semantic search, or a search for the records that point at a given
record, failed with an internal error when one of the record ids it named was a number larger than
any record id can be (or, for the related search, not a whole number). Such an id is now simply
treated as naming no record: the other records keep their order, and the related search finds the
records pointing at the ids that can exist.
