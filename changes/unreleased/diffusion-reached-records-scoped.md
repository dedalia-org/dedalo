---
title: A scoped publication run no longer publishes iconography scenes, iconography terms or IRI labels of records its user cannot read; an RDF document that reaches a link limit is published.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-hop-target-frontier, WC-2026-12-11-diffusion-field-failure-holds-record, WC-2026-12-11-rdf-link-depth-bound
---
When a user who is not a global administrator publishes, the values a field copies from other records — the scenes and terms of an iconography field (including a term whose label is itself taken from another record), the label of an IRI, the parents of a term — now come only from records that user may read, like the related records of a portal already did. An iconography term stored without a valid record reference is left out, for every publisher: it no longer leaves an empty or `_<id>` part in the published value. The few value producers that still read another record unchecked are listed, with their reason, in the engine's own code.

An RDF document whose link reached its limit (too many skipped references, too many linked records) or links a record that has no identifier was held back on every run, so it was never published or never updated. It is now published without the part beyond the limit, and the run report names what was left out. A property or a linked record that fails to resolve (for example a database timeout), or a linked class with no base address in the publication services, still holds the document back, keeping the previous one.
