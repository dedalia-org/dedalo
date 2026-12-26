---
title: Taking over an existing site builder install refuses what would leave its sites or service down.
type: fixed
audience: admin
date: 2026-12-23
---
`provision adopt` could end with "adopted" while the new service did not start or an old virtual host
still answered for a site. Now it:

- names a virtual host written by hand that is still enabled for one of the sites, and writes nothing
  until you move it away;
- checks the old `SERVICE_TOKEN` and `OPENCODE_ENV` before it stops the service that works;
- fails, as `apply` does, when the service it started does not stay up.

See [Site builder](./administration/site_builder.md).
