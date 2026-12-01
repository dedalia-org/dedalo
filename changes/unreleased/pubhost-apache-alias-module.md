---
title: The publication host's guided install checks Apache's alias module too
type: fixed
audience: admin
date: 2026-12-01
---
The web include the guided install writes for Apache uses `Alias` (the media rules, the v1 API)
and `RedirectMatch` (the v2 address without its final slash), both from `mod_alias`, but the
install did not check that module. On a site where it is disabled Apache refused the include.
The guided install now checks `alias` with the other modules and, on Debian and Ubuntu, enables
it with them.
