---
title: The Publication API v2 address without its final slash no longer answers "not found" on Apache
type: fixed
audience: admin
date: 2026-12-01
---
On a publication host served by Apache, `https://<site>/dedalo/publication/server_api/v2` (no slash
at the end) answered 404 while `…/v2/` worked. The web include the guided install writes now sends
the address without the slash to the one with it (a permanent redirect, the query kept). nginx
already did this by itself. Re-run the guided install on the publication host to get the new
include.
