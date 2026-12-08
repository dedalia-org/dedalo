---
title: Listing a publication-host install's questions no longer leaves an instance lock behind
type: fixed
audience: admin
date: 2026-11-30
---
Where fapolicyd runs, `sh install.sh <instance> … -- --questions` let init take the instance's lock
on its way out to withdraw install.sh's rule file, which created
`/var/lib/dedalo_publication_host_init/<instance>/init.lock` — so on a fresh server the listing left
that directory behind. The listing now creates nothing: init leaves the rule file to install.sh,
which puts it back as it was.
