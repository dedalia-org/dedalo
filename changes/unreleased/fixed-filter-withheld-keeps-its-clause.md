---
title: A list narrowed by another field no longer reveals that field to a user who may not read it.
type: security
audience: user
date: 2026-12-22
wc: WC-2026-12-22-fixed-filter-withheld-clause
---
Some selectors only offer the records allowed by another field of the record. The value of that field was sent to the browser whoever was asking. It is now withheld from a user who may not read it. The options of a select are still the ones the record allows, for every user; a search picker that cannot apply the restriction offers nothing.
