---
title: Publication host init asks before it gives an existing site home to root
type: changed
audience: admin
date: 2026-11-30
breaking: true
---
In the home layout the site's home has to be root's, and init changed the owner of an
existing home (the museum's own site directory) as one of the lines behind *Apply these N
changes?*. It is now a question of its own: init lists what the change does and changes the
owner only when you choose it and type `yes`. You can also do it by hand, or keep the home as
it is and install under the system directories.

A run without a terminal (`--yes`) no longer changes that owner: it stops before anything is
done and names `--decide home.root=act`. Scripts that install onto an existing, non-root site
home with `--yes` must add that option
([`home.root`](./install/publication_host_troubleshooting.md#init-home-root)).
