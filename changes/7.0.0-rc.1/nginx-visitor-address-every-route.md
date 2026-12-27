---
title: On nginx, every route tells the server the visitor's real address.
type: security
audience: admin
date: 2026-12-23
---
The nginx sites passed the visitor's address to Dédalo on the API and upload routes only. On the
others — file downloads and pages — a client could send an address of its own choosing, and the
activity log recorded that one for a download. Every route now sends the real address, in the site
the installer writes and in the reference files. An installed site gets it with
[`--refresh-units`](./install/installer_reference.md#-refresh-units-the-one-maintenance-verb) or, on
Docker, with the next image update. If you wrote your site by hand, set the headers for all of its
routes: see [Reverse proxy](./install/reverse_proxy.md).
