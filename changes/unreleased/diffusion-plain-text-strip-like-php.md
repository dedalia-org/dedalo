---
title: Plain-text publication values strip markup exactly as v6 did, and text processed by `parse_tag_to_html` no longer publishes `&amp;`.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-06-published-text-area-entities
---
Text published as plain text — an RDF literal, a `parser_map` custom map — now removes markup with v6's rules: an unfinished tag such as `<img src=x onerror=…` (typed as text in a text area) is removed to the end of the value instead of being published, where a public page could have turned it into a live element. Text-area fields published through the `parse_tag_to_html` or `get_diffusion_v5_references_html` functions now publish `Tom & Jerry` in those plain-text places, where they published `Tom &amp; Jerry`.
