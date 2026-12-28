---
title: A radio button field keeps one option when a tool or the assistant writes it.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-09-03-monovalue-insert-replaces
---
Adding an option to a radio button field from outside the form (the *Propagate* tool with *Add*, the assistant, an import) stored a second option that no page showed. The new option now replaces the stored one, and *Propagate* refuses *Add* on these fields. The same applies to the model field of a thesaurus term.
