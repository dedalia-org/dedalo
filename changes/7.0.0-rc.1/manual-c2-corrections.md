---
title: Manual corrections — maintenance refusals, stored password hashes, the diffusion pending-deletions count, menu visibility, the media cookie.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
---
Several pages described behaviour the server no longer has. Maintenance mode answers open sessions with `auth.maintenance` and a toast, not the re-login window ([maintenance status](./administration/maintenance_status.md)). A stored password hash is kept as is only at the server's own Argon2id parameters; any other `$argon2…` value is refused, never stored unhashed ([component_password](./core/components/component_password.md)). The diffusion tool's badge count uses the read-only `count_pending_deletions` action; `retry_pending_deletions` always runs a real retry ([tool_diffusion](./development/tools/reference/tool_diffusion.md)). The menu shows Maintenance and Ontology only with their profile grant, even to administrators, and only an administrator who is also a developer skips the area filter ([menu](./core/ui/menu.md)). The media cookie has one value per session, removed when the session ends — not a daily value.
