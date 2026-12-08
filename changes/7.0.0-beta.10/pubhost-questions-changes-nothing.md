---
title: Listing a publication-host install's questions no longer changes the server
type: fixed
audience: admin
date: 2026-11-30
---
`sh install.sh <instance> … -- --questions` promised to change nothing, yet left a full copy of
the source and Bun (about 170 MB) under `/var/lib/dedalo_publication_host_init`, Bun's caches under
`/root/.bun`, and, where fapolicyd runs, restarted it with a rule file of its own. It now stages
into a directory of its own and removes it, and the instance's directory when it made it, however
the listing ends; an earlier run's stage, and the state of another instance installing meanwhile,
are left as they were. Where fapolicyd had to be told about
the staged Bun, the rule file is put back as it was and fapolicyd reads it again — both said; if it
cannot be, the listing says the file still holds its rules and prints the command that restores
the copy it kept. The digest
or sha256 is still confirmed first (the listing runs that code as root), and the question says so.
