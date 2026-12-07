---
title: A field the search panel offers can be added by every user who sees it.
type: fixed
audience: user
date: 2026-12-07
wc: WC-2026-12-07-search-element-grant
---
In a thesaurus search panel a user whose profile grants a field only in one hierarchy saw the
field in the list, but dropping it into the search answered "Insufficient permissions". The
same happened to an administrator adding a created/modified field. Those fields are now built
for that user, a value can be picked in them, and saved searches using them load again.
Building or filling the field does not show the user any record they could not open before. Opening a record still checks the user's
permission on that record exactly as before.
