---
title: The OpenAPI file of the Publication API lists every answer of every route.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
---
`401`, `429` and `504` were missing from all of them, so a generated client did not know them. The example that walks a long list now encodes its brackets and works with `curl`. The manual also warns that v2 does not apply the restricted terms of v1. See [Migrating from v1](./diffusion/publication_api/v2/migration_from_v1.md).
