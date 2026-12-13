---
title: Publication host on one machine: the install block installs from the release archive, checked against its published sha256.
type: security
audience: admin
date: 2026-12-12
---
The **Install on this server** block no longer runs anything from this server's own Dédalo
folder, which the account that runs Dédalo can change. Its last line is now the installer's
new `--publication-host` command, run from the release archive of the version this Dédalo
runs: you set `URL` (the archive on the official code server) and `SHA` (the sha256 the release
was published with, compared with the release listing on GitHub) before you paste the block;
the panel names the version and never fills in either value. `install.sh` checks the archive
before it extracts anything and refuses a different sha256, and also an empty `URL` or `SHA`
(a variable left unset), instead of falling back to the folder it sits in. The command then
refuses to run from anything but that verified copy, installs the agent's dependencies into
it, and starts the guided install from it. It also refuses a release older than the one the
agent was last installed from on this server (root keeps that record in
`/var/lib/dedalo-install/publication-host/.release`), since the version the panel names comes
from files the account that runs Dédalo can change; add `--allow-downgrade` to go back on
purpose. See
[Publication host on one machine](./install/publication_host_one_machine.md#run-it) and the
[installer reference](./install/installer_reference.md#-publication-host-the-one-machine-publication-host).
