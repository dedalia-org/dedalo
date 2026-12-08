---
title: Check config reports a web server whose body limits no longer fit the engine.
type: added
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-check-config-proxy-body-limits
---
The web server in front of Dédalo refuses request bodies past its own limits, which are derived
from the engine's caps (`SERVER_MAX_JSON_BODY_AUTH_BYTES`, `SERVER_MAX_BODY_BYTES`). Raising
a cap after the site was written used to make the web server refuse, with a bare 413, saves or
uploads the engine would accept. The production installer and the Docker stacks now record the
limits they gave the web server as `DEDALO_PROXY_BODY_LIMITS`. The Maintenance **Check config**
card compares that record with the engine's caps and, when they differ, names the limit to set.
On a Docker stack, after you raise the nginx limit, set `DEDALO_PROXY_BODY_LIMITS` in
`.dedalo.env` to match. On a production instance, apply a raised cap with the installer's
`--refresh-units` (as root): it re-renders the site, the record and the install record together
from `private/.env`, tests and reloads the web server, and the card clears after the instance's
restart. If `private/.env` is there but cannot be read as the instance's own file (a symbolic
link, not a regular file, over 1 MiB) or does not parse, the refresh stops and changes nothing,
instead of applying the default limits.
