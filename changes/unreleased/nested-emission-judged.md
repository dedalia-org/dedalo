---
title: A list or search field can no longer show a linked record's field the user may not read through a crafted column map.
type: security
audience: developer
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-nested-emission-judged
---
A nested column (a field of the records a portal links to) is now judged at the section its value
actually comes from. A hand-built request could before name a linked field under a self-linking
portal, a search chip outside the field's targets, or a `get_ddo_map` column carrying its own
`tipo` / `section_tipo` / `parent`, and read a field the user holds no grant on. The application's
own screens are unchanged.
