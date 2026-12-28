---
title: The RDF import no longer stores half-read dates, false map points or a wrong linked record.
type: fixed
audience: user
date: 2026-12-24
---
- A date such as `25-12-1999` was stored as December of the year 25, and `1999-12-3` lost its day. A date the import
  cannot read whole is now reported as skipped. A month and day (`--05-12`) is stored with both.
- An empty latitude or longitude was stored as 0. It is now reported as skipped.
- Two legends or designs with different texts that share one translation were linked as one record. They are now two.
- When the record that would hold the link to a person or a place cannot be created or linked with your permissions, the
  person or place is no longer created on its own.
- When the database fails part-way, the report still names what was already imported.

See [Import RDF](./using/tools/using_import_rdf.md).
