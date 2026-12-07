---
title: Publication API v2 `auto` links now resolve.
type: fixed
audience: developer
date: 2026-12-07
wc: WC-2026-12-07-publication-api-v2-auto-links-resolve
---
`resolve_relations={"<column>":"auto"}` never resolved through the API: the link cell (`{"table":…,"section_id":…}`) is decoded from its stored JSON before resolution runs, and resolution only recognised the still-encoded text, so the link came back unchanged. It now resolves to the linked record, at the top level and in nested keys (`"a.b":"auto"`). A link whose table name is not a valid identifier or whose `section_id` is not an integer is still returned as stored. See [Resolving relations](./diffusion/publication_api/v2/querying.md).
