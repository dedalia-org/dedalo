---
title: A published value is no longer altered by `$` sequences or `${…}` text it contains.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-single-pass-substitution
---
Publishing text with reference tags (`get_diffusion_v5_references_html`) copied a reference whose stored data contained `$'`, `$&` or `` $` `` incorrectly — the published text repeated parts of itself, and a record with many such tags could stop the publication run by exhausting its memory. An RDF property built from a `text_format` template also replaced `${…}` text that an editor had typed inside a value. Both now publish the stored text exactly as written.
