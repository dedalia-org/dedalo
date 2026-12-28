---
title: The manual states the real limits and rules of exports, publication and maintenance.
type: fixed
audience: admin
date: 2026-12-24
---
Several pages described an older behaviour. The corrections that may change what you do:

- **Publication:** a section with no publication component publishes every record you select; a `field_enum` column decides nothing. When you migrate from the old publication service, remove `DEDALO_DIFFUSION_NATIVE_ELEMENTS` before you stop that service. See [the publication flow](./diffusion/diffusion_data_flow.md) and [the publication engine](./diffusion/native_engine.md).
- **Exports:** 16,384 columns is the default limit of every format, not only of spreadsheets, and a streamed export ends after 60 minutes. See [exporting data](./using/exporting_data.md).
- **Restoring a database:** use the restore command only. The recipe to do it by hand is gone, because the database it made was open to every other database user of the server.
