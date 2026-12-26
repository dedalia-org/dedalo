---
title: Published children and links keep the order set in the record.
type: fixed
audience: admin
date: 2026-12-25
breaking: false
wc: WC-2026-12-25-diffusion-locator-own-order
---
A `parser_locator::get_locator` column sorted every list by section, so a child from another section
went to the end. Only the lists of records that point to this one are sorted now.
