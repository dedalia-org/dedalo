---
title: The guide for moving to the Publication API v2 names the right replacement for `resolve_portal`.
type: fixed
audience: developer
date: 2026-12-23
---
It pointed to `resolve_inverse_relations`, which returns the records that point to this one. The replacement is `resolve_relations`, with the columns written out. The guide also shows how to list the children of a thesaurus term, and the setup pages give the Bun version the service needs. See [Migration from v1](./diffusion/publication_api/v2/migration_from_v1.md).
