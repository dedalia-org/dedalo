---
title: A CSV link written with zeros in front (`007`) is refused with a message.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-08-27-csv-ingest-refusals
---
In a column that holds links as a plain list of record numbers, `007` was stored as a text that
points to no record, over the links the record had, and the report said nothing. The cell is now
rejected and listed in the report, and the record keeps its links: write the numbers without zeros
in front. A link to a section of an [external service](./core/system/external_services.md) keeps
its zeros, because they are part of the identifier of that service. See
[Importing data](./using/importing_data.md#alternative-formats-to-import-related-data).
