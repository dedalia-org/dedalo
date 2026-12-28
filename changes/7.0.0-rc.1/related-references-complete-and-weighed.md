---
title: Related terms over a widely linked record are complete again, and showing them no longer slows down large lists.
type: fixed
audience: user
date: 2026-12-17
breaking: false
wc: WC-2026-12-13-related-feed-bounded, WC-2026-12-06-related-references-page-scope
---
A record linked from more than 100 others through a bidirectional or multidirectional *related* field (an equivalence between thesaurus terms, for example) lost every link past the first 100: the computed references shown on the record and their total, the values a field copied from it, and the exported references all came out short, with no warning. They are complete again; only the thesaurus tree icon still reads a first page. A list whose rows share one equivalence class that spans several thesauri now resolves the class once per list instead of once per row, and the references a list or record shows are counted on the request's work budget before they are read, so an oversized request is refused instead of stalling the server. See [component_relation_related](./core/components/component_relation_related.md).
