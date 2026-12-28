---
title: An Apache instance's web backend now bounds how long it waits for a request.
type: security
audience: admin
date: 2026-12-17
---
Every Apache instance runs its own web backend on a loopback port, which any account on the host can connect to. The backend refuses a request without the host's secret header, but only once it has read the request, and it had no bound on that read but its 300-second `Timeout`. So a local account holding a few hundred slow connections could stop an instance's site, and then the host's shared Apache, whose workers wait on the stalled backend.

The backend now loads `mod_reqtimeout` and writes its limits out in its configuration: `RequestReadTimeout header=20-40,MinRate=500 body=20,MinRate=500` (the request line and headers within 20 to 40 seconds, the body within 20, each at 500 bytes a second at least). These are the module's own defaults, the bound the distributions already give the host's Apache, now visible in the file. The backend keeps `Timeout 300` for long uploads and exports, and the number of workers stays the server's default. The host's proxy to the backend now gives up on a backend that does not answer the connection within 5 seconds (`connectiontimeout=5`) and waits up to 300 seconds for a reply (`timeout=300`). An existing install takes both with `--refresh-units`, which re-renders the site and the backend's configuration ([Install by hand](./install/manual_install.md)).
