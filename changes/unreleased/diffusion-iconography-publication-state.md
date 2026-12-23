---
title: An iconography field no longer publishes the terms of a record marked as not public, and one that cannot be read reports an error instead of emptying the public value.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-iconography-publication-state
---
Fields that use `get_diffusion_iconography` copied the terms of a linked record into the public table even
when that record, or the term itself, was set to *Public: no*. They now follow the same rule as every other
linked field.

Many fields of this kind in the distributed ontologies do not say which component holds the terms
(`inner_relation`). Such a field used to publish an empty value over the previous one while the run ended
as correct. Now the publication reports the field, the linked section and what to correct, and the records
it affects keep their previous publication until the ontology is corrected.
