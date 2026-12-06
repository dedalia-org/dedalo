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
`.dedalo.env` to match. On a production instance the record is the installer's and follows the
site it wrote, so the card keeps reporting a raised cap until the installer writes the site again.
