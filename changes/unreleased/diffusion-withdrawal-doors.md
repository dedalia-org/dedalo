---
title: A deleted or withdrawn record leaves the public website in the cases where a copy used to stay.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-withdrawal-doors
---
Some copies of a record stayed public after the record was deleted or set to *Public: no*:

- the XML and RDF files the previous version of Dédalo had published under its own file names;
- a deleted record whose diffusion element has an error in its configuration;
- a record published through an alias of a table, when the publication element is itself an alias of another one;
- every record deleted while `DEDALO_DIFFUSION_DOMAIN` was missing or misspelled. The deletion is now kept as pending
  and is completed when the setting is corrected.

With that setting wrong, rebuilding the media index also emptied it and answered that all was well. It is now refused,
and so is a thesaurus reset. The `public_tier` reconcile finds the copies left by earlier versions; what it removes is
now written to the record's publication history.

The same reconcile also finds the XML files the previous version left for a record that is no longer public.
A section whose ontology node names a record table this version does not have no longer stops the reconcile: the section is
listed under `unjudgeable`, nothing of it is removed, and the other sections are compared.
