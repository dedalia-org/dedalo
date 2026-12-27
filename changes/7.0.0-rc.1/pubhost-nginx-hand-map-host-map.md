---
title: Publication host: init no longer replaces a live nginx host map with a hand-placed map.
type: fixed
audience: admin
date: 2026-12-11
---
On an nginx host whose host media map already held another instance's rules, moving a map
you had placed by hand (`web.nginx_manual_map.<id>`) rewrote the host map from the hand map
alone, and a failed configuration test or a resumed run deleted the host map instead of putting
it back. init now moves a hand map only onto a host that has no host map yet; otherwise it
asks you to remove the hand map yourself, and it never removes a host-map file it did not
create. See [the troubleshooting entry](./install/publication_host_troubleshooting.md#init-web-nginx-manual-map).
