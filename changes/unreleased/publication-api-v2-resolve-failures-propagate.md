---
title: Publication API v2 relation resolution no longer hides a failed read behind a 200.
type: fixed
audience: developer
date: 2026-12-07
breaking: true
wc: WC-2026-12-07-publication-api-v2-resolve-failures-propagate
---
When `resolve_relations` or `resolve_inverse_relations` could not read a related table, the request still answered `200` with the column left as its raw ids (or the inverse locator silently gone) — and that degraded answer was cached like any other. A read that fails is now a `500` with the problem type `relation-resolution-failed`, naming the column and table (`relation: {path, target}`); the database error goes to the server log only. A target table named in the request that does not exist — a misspelling, or one map reused across tables — is now a `400` instead of a silent no-op: check the maps your website sends. An `auto` link to a table that was not published now resolves to `[]` instead of the raw link. Related records that are simply missing are still left out, as before. See [When resolution fails](./diffusion/publication_api/v2/querying.md#when-resolution-fails).
