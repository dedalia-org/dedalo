---
title: The Publication API says when a relation is longer than it resolves.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-api-v2-long-relation-notice
---
`resolve_relations` resolves the first 50 records of a cell. A longer relation was cut in silence; now `notices` names the column and how many records were left out (`resolve.truncated`). The tapes of an interview past the 50th, and its speakers, are reported too. See [Querying](./diffusion/publication_api/v2/querying.md#forward-relation-resolution).
