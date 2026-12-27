---
title: The publication host's hourly audit-trail rotation refuses an audit directory another account could move, and a refused rotation is reported as broken.
type: fixed
audience: admin
date: 2026-12-16
breaking: false
---
On a publication host, the audit-rotate unit now refuses to run when a directory above the audit trail could be moved by an account other than root. It exits with code 2 and names the directory. A rotation that is refused or fails now ends with `[audit-rotate] BROKEN` and exit code 1, so the unit shows as failed instead of passing quietly. While it swaps the trail, the rotation closes the audit directory to every other account. If a step fails, it puts the protections back and reopens the directory at once instead of an hour later. Agent audit lines written during that moment wait and land once. A partial rotation left behind by an earlier version is recognised and cleared, instead of being refused on every later run. See [the publication host operations guide](./install/publication_host_operations.md).
