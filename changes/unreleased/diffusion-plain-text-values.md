---
title: Columns can publish a text without its HTML.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-plain-text-values
---
Three new options. The parser `parser_text::strip_html` removes the HTML tags of a value; `keep`
lists the tags that stay (`["img"]`) and `trim: true` removes the outer spaces. The `ddo_map`
function `get_plain_text` publishes a text without its tags and its editor marks. In
`parser_global::merge_columns`, `plain_text: true` publishes the merged search text without HTML.
