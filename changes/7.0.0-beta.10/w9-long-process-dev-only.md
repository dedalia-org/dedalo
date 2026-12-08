---
title: The long-process stress test of the maintenance panel is refused outside a development server.
type: security
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-long-process-dev-only
---
*Unit test → long process* is a development probe, but any maintenance administrator could start it on an installation, as often as they liked, and fill the maintenance job lane that code updates, ontology updates and backups wait for. It is now refused unless `DEDALO_DEV_MODE` is on, like the test table reset, and the panel no longer offers it elsewhere. See [Maintenance area](./core/areas/area_maintenance.md).
