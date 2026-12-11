---
title: Publication host on one machine: the install block runs a checked, root-only copy of install.sh.
type: security
audience: admin
date: 2026-12-11
---
The **Install on this server** block no longer runs `install.sh` straight from the release tree,
which the account that runs Dédalo can change. The block now copies the script to
`/root/<instance>.install.sh` and checks the copy against the sha256 the panel read when it showed
the block. It then runs that copy. If the script changed in between, the block runs nothing and
asks you to reload the panel. If the panel cannot read the script, the block says so and contains
nothing to run.
