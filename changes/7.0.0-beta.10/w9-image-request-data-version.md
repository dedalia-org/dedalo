---
title: An image update can no longer be requested while the database is off the code's data version.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-image-request-data-version
---
The Docker image update request now asks the same data-version check as the code update: with a pending data update, a database newer than the code, or an unreadable data version, the request is refused with the reason and nothing is recorded. Run *Update data* first (or restore the matching database). See [Updates](./administration/updates/index.md).
