---
title: The app page is served by the engine, with its Content-Security-Policy, on every web server site.
type: security
audience: admin
date: 2026-12-11
---
The installer's sites and the reference configurations served `/dedalo/core/page/` and the other HTML documents straight from the client folder, so the page reached the browser without the engine's `Content-Security-Policy`. Every site now proxies the page and every `.html` document under `/dedalo/` to the engine; scripts, styles and images are still served from the folder. Re-render an installed site with `--refresh-units`; a hand-written site needs the page location of the updated [reference configurations](./install/reverse_proxy.md#a-site-written-by-hand).
