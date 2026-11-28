---
title: The Publication server API panel opens the API docs on the paired publication host
type: fixed
audience: admin
date: 2026-11-28
breaking: true
wc: WC-2026-11-28-publication-api-docs-from-pairing
---
Maintenance › Publication server API showed one "Open API v2 docs" button built from `DEDALO_PUBLICATION_API_V2_URL` alone. Set to a root-relative value such as `/dedalo/publication/server_api/v2`, it opened the documentation on the work server, which answered "not found", even when the publication host was paired elsewhere. The panel now shows one button per paired publication host, built from the public address recorded at pairing and that host's API path, plus an "Open API v1 docs" button for a host that serves v1. `DEDALO_PUBLICATION_API_V2_URL` remains for an API that was not paired through the panel, but it must now be an absolute `https://` address: a root-relative value is ignored and reported at start-up. **Action needed** only if you set it to a root-relative value for an API that is not paired: give the absolute address instead. See [the publication API page](./diffusion/publication_api/publication_api.md).
