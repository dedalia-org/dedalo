---
title: RHEL with fapolicyd: the first API push works, the installer's own package installs, and a re-run no longer asks to change a file's owner
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-publication-host-fapolicyd-rules
---
Three things failed on RHEL 10 with fapolicyd running as the distribution configures it.

**First use's API push was refused** (`trust_failed`). The publication host trusted every file
of every release, one line each, in `/etc/fapolicyd/trust.d/dedalo_<instance>`. One Publication
API v2 release is about 40 000 files, which overflowed fapolicyd's trust database
(`MDB_MAP_FULL`), and the panel blamed a timeout. The publication host now writes one rule file
per instance, `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules`. It names
directories: the site's Bun may run, and open the agent's code and the releases. A push changes
nothing under `/etc/fapolicyd` and adds nothing to the trust database. Run the guided install
again on a publication host that has fapolicyd: it writes the rule file, then removes the trust
file, the service `dedalo-pubhost-trust-<instance>` and its record. You do not need to raise
`db_max_size`. If fapolicyd still denies a release, the push is refused with `fapolicyd_denied`,
and the message names the file, the rule file and the commands that show which rule denied it.
init no longer asks about fapolicyd's `integrity` mode or its `trust` sources: they concern
trusted files only.

**The work system's installer could not install one package** (*EPERM: failed copying files
from cache*, `@opentui/core-linux-…`). That package has a native library, and fapolicyd's
`41-shared-obj.rules` denies every program an untrusted shared library before it reads
Dédalo's rules, which were named `42-dedalo-…`. They are now named `40-dedalo-<name>.rules`, so
fapolicyd reads them first. A failed dependency install under fapolicyd now says whether the
rule file is in place, and how to see which rule denied the file, instead of asking you to
check a file that was there.

**The first re-run after a push asked "Apply these 2 changes?"** to change the owner of a file
under `/etc/fapolicyd` from `root:fapolicyd` back to `root:root`. Both are right, and init now
leaves the file alone
([hardened hosts](./install/publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).
