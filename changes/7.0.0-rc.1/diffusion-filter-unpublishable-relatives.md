---
title: A field that filters unpublished records now also filters unpublished parents and children.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-filter-unpublishable-relatives
---
A field declaring `filter_unpublishable` still published data of a parent or child record marked as
not publishable. Those records are now left out. Elements with such fields must be published again.
