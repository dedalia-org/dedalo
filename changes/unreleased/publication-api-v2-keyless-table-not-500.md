---
title: Asking the public API for a record of a table that has no record ids now answers "not found" instead of a server error.
type: fixed
audience: admin
date: 2026-12-17
wc: WC-2026-12-11-publication-api-v2-resolve-paths-and-columns
---
Every publication database has a table without the `section_id` column, `publication_schema`, and the public API v2 lists it among the tables. Asking it for a record by id, cutting a fragment from it, or naming it as the target of `resolve_relations` or `resolve_inverse_relations` made the database refuse the query, and the API answered `500` and wrote an error to the server log, for any anonymous caller. A record request on such a table now answers `404`, a resolve target you name answers `400`, and a link the published data makes to it resolves to nothing. See [querying](./diffusion/publication_api/v2/querying.md).
