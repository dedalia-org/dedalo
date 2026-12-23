---
title: Site builder: an instance restored on another host works, and is no longer called converged too early
type: fixed
audience: admin
date: 2026-12-23
---
A backup keeps the user and group numbers of the host it was made on. After a restore on a new host,
`provision apply` left the sites' files and published releases with those numbers and `check` said
"converged", while the site builder could not read its sites and the web server could refuse the published
pages. Now `check` reports those files and `apply` gives them to this host's accounts, with the site builder
stopped meanwhile. See [Backups](./administration/site_builder.md#backups).
