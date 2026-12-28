---
title: The local health check of the Publication API v2 works when API keys are set.
type: fixed
audience: admin
date: 2026-12-22
wc: WC-2026-12-22-publication-api-v2-local-health-without-key
---
With `API_KEYS` set, the publication host's own check of `/health` was refused, so a healthy release was taken for a broken one and could not be installed. A request made on the server through the service's private socket now gets the status alone, without a key. Every request that comes through the web server or the network still needs one.
