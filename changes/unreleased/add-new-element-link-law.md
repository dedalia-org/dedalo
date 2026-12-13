---
title: The '+' button of an indexation portal now stores a link the indexes can see
type: fixed
audience: user
date: 2026-12-13
wc: WC-2026-12-13-add-new-element-link-law
---
Creating a new record with a portal's '+' button stored the link with the generic link
type, whatever relation type the portal declares. On indexation portals the new term
then never appeared as indexed (index lists, the thesaurus indexation count, the
"indexed" search). The link now carries the portal's own relation type, the language of
a translatable field, replaces the value of a single-value field, and '+' is refused —
without creating a record — when the field already holds its maximum number of links.
