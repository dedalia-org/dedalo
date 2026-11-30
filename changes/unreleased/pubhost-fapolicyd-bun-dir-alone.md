---
title: A publication host's fapolicyd rule is never written for a Bun in a shared program directory
type: security
audience: admin
date: 2026-11-30
---
The instance's fapolicyd rule file lets every account run the programs in the directory of the
site's Bun. That directory had to be root's, and nothing more: a `bun_bin` declared as
`/usr/local/bin/bun` produced a rule that let every account run everything in
`/usr/local/bin`, whatever fapolicyd thought of it. The guided install now refuses a directory
that holds anything beside Bun, names what it found there, and says where Bun belongs
(`/opt/dedalo/bun/<version>/`). The layouts the install proposes are not affected
([fapolicyd](./install/publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).
