---
title: A publication host's audit trail is rotated monthly, sealed and hash-chained.
type: added
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-pubhost-audit-rotation
---
`provision apply` now installs a root timer that rotates the agent's audit trail when it is a
calendar month old or 64 MiB, whichever comes first. Each rotated segment is compressed,
read-only and immutable, and starts with the SHA-256 of the segment before it, so a truncated,
edited or deleted segment is detected (`audit_rotate_main.ts verify`, also run by every
rotation). No line is lost during a rotation: it waits for every entry being written, and one
interrupted at any step is finished by the next run without sealing anything twice. Everything is kept by default. The new optional
declaration key `audit_retention_months` deletes older segments, leaving a record of each one.
See [the audit trail](./install/publication_host_operations.md#the-audit-trail).
