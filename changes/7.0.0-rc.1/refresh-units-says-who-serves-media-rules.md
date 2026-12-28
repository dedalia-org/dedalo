---
title: The `--refresh-units` report says which web server tested and serves the media rules.
type: fixed
audience: admin
date: 2026-12-17
---
After refreshing the installed units, the report always said the media rules had been copied and nginx reloaded — on an Apache host too, where nginx is not involved. It now names the directory and the server: nginx (validated and reloaded) or the instance's own `dedalo-web@<instance>` backend (tested and reloaded with it when the rules changed).
