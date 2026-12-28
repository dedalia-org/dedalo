---
title: A published author without a first name no longer gets another author's.
type: fixed
audience: admin
date: 2026-12-25
breaking: false
wc: WC-2026-12-25-diffusion-map-pairs-by-record
---
A `parser_map::custom` column paired names and surnames by position, so `et al.` could go out with the
first name of another author. They are now paired by person, and a missing part stays empty. Publish
the columns that use it again, for example the thesaurus bibliographies.
