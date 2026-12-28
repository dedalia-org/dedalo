---
title: On a publication host, the Publication API v2 and its `v2.env` are no longer in the site's home.
type: security
audience: admin
date: 2026-12-23
breaking: true
wc: WC-2026-12-23-pubhost-api-v2-outside-home
---
The API v2 service runs always, and it ran code and read settings under the site's home, so a hosting panel that gives the home back to the site's account let that account choose what the service runs. Now `v2.env` is `/etc/dedalo_publication_host/<instance>/v2.env` and the releases are under `/var/lib/dedalo_publication_host/_host/api_v2/<instance>/`, owned by root. On a host of v7.0.0-beta.10 or earlier, run `provision apply` once: it copies `v2.env` byte for byte and every release, restarts the service from the new place and only then removes the old directory. If it stops half-way, the service can still start, and the next `apply` finishes. You push nothing again for v2. Change your own scripts and backups that name the old `v2.env`. `apply` stops before changing anything if it finds two different `v2.env` files. To go back to an older agent, copy `v2.env` back first and push the API again. See [A host of v7.0.0-beta.10 or earlier](./install/publication_host_operations.md#a-host-of-v700-beta10-or-earlier).
