---
title: Publication API v2 relation resolution now returns only the requested language.
type: fixed
audience: admin
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-publication-api-v2-resolve-honours-lang
---
With `lang=lg-spa`, `resolve_relations` and `resolve_inverse_relations` used to return every language variant of each related record in the same array (an image or event appeared once per published language, nested relations too), so galleries repeated items and consumers picking the first entry showed the wrong language. Resolved rows are now the requested language only, at every nesting level. Without `lang`, all variants are still returned.
