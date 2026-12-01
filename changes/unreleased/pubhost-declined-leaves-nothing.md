---
title: Saying no at a publication-host install's confirmation leaves nothing behind
type: fixed
audience: admin
date: 2026-12-01
---
Answering `n` when `sh install.sh <instance> …` asked to confirm the source's digest (or the kit's
sha256) said *declined: nothing was run*, yet left a copy of the source and the draft, and the
instance's install lock, under `/var/lib/dedalo_publication_host_init`. The same happened when the
digest or sha256 was not confirmed off a terminal. Now the run removes what it made there: its
staging folder, and the lock file and folders when it was the run that created them. Anything
another process put there stays, and the run says so.
