---
title: Site builder: `provision apply` no longer exits 0 on a host that still serves a removed site
type: fixed
audience: admin
date: 2026-12-11
---
After a site is removed from a declaration, its vhosts stay on the host until an operator
retires them. `provision apply` listed those files, but when it had nothing else to do it
still printed "converged — nothing to do" and exited 0, so a scheduled run read the host as
matching its declaration. Now it exits 3 whenever such a file is found, as the guide says,
and neither `apply` nor `check` prints "converged" while one is there. See
[the site builder guide](./administration/site_builder.md).
