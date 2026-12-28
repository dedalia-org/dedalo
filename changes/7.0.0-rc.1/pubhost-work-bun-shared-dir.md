---
title: Publication host: init no longer prints a fapolicyd rule that lets every account run a shared program directory for the work system's Bun.
type: security
audience: admin
date: 2026-12-11
---
When the work system on the same server runs a Bun from a directory that holds other programs
— a hand-installed `/usr/local/bin/bun` — the commands init printed for `host.fapolicyd_work`
wrote `allow perm=execute all : dir=/usr/local/bin/`, letting every account run every program
there past fapolicyd. The same rule already refused it for the publication host's own Bun. init
now holds the work system's Bun to it too: it lists that directory, and when it holds anything
but the Bun (or cannot be listed) prints no rule, names what else is there, and asks you to
install Bun under `/opt/dedalo/bun/<version>/`. See
[the work system under fapolicyd](./install/publication_host_rhel.md#the-work-system-under-fapolicyd).
