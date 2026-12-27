---
title: An nginx reload counts as done only when nginx took the new configuration
type: fixed
audience: admin
date: 2026-12-27
---
nginx can refuse a configuration at the reload although its own test passed, and then it goes on with the previous one while the reload command succeeds. That happened on every update from 7.0.0-beta.10: two request-limit zones kept their names and changed what they count by, so nginx went on with the old site and the update said "nginx reloaded".

- The zones have new names: `dedalo…_api_ip` and `dedalo…_upload_ip`. **On a site written by hand, rename them** where they are defined and where they are used, as in `deploy/nginx.conf`.
- The installer, `--refresh-units`, the media-rules script and the certificate renewal now wait for nginx's new worker processes. If none appears within 30 seconds they stop, say that nginx kept its previous configuration, and point to its error log and to `systemctl restart nginx`.
