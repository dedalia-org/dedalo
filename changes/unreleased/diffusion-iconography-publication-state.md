---
title: An iconography field no longer publishes the terms of a record marked as not public, and one that cannot be read is reported as an error instead of ending as correct.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-iconography-publication-state, WC-2026-12-23-diffusion-iconography-chain
---
Fields that use `get_diffusion_iconography` copied the terms of a linked record into the public table even
when that record, or the term itself, was set to *Public: no*. They now follow the same rule as every other
linked field.

Many fields of this kind in the distributed ontologies do not say which component holds the terms.
It is now a step of the `ddo_map`, below the portal that carries the function. Such a field used to publish an empty value over the previous one while the run ended
as correct. Now every publication reports the field, the linked section and what to correct. The rest of the
record is published, with that field empty, until the ontology is corrected.
