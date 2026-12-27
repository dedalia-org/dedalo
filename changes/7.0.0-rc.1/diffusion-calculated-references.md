---
title: A related-records column can publish the relations that other records declare.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-calculated-references
---
When type A names type B as its equivalent, B published nothing about A. In the `ddo_map` entry of
a related-records component, the new key `calculated_references` adds those relations after the
stored ones: `"row_language"` publishes their names in the language of the row, `"main_language"`
always in the main language. In `parser_helper::merge`, `mark_untranslated: true` writes a name
borrowed from another language inside `<mark>`. Without these options nothing changes.
