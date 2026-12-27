---
title: A published text no longer shows the address of a record that is not published, however its mark was stored.
type: security
audience: admin
date: 2026-12-26
breaking: false
wc: WC-2026-12-24-diffusion-plain-text-values
---
A mark in a text (a person, a note, an image) names a record of the archive. When that record is not published, its address is left out of the published text. Marks stored with their brackets as entities (`&#91;person-…&#93;`) escaped this rule, and so did every mark of a text used as a thesaurus term. Both now follow it. Publish again the elements whose texts have such marks.
