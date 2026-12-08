---
title: The publication host's install block can be pasted whole, and a RHEL host no longer needs a hand-run fapolicyd trust entry
type: fixed
audience: admin
date: 2026-11-30
---
Pasting the panel's whole **Install on this server** block into a root shell and answering `y`
ended with *install.sh: declined: nothing was run*: whatever the paste carried after the last
command (an empty line was enough) was waiting in the terminal and was taken as the answer.
`install.sh` now discards what was typed or pasted before its question is on the screen and
reads the answer from the terminal after it. A `y` pasted ahead of the question is not a yes.

On a host where fapolicyd runs (RHEL), `install.sh` stopped once and printed a
`fapolicyd-cli --file add … --trust-file dedalo_init_<instance>` line to run by hand for the Bun
it stages. It now writes one rule file of its own,
`/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-<instance>.rules`, for that Bun's directory
(root's, mode `0700`, checked before anything is written), restarts fapolicyd and goes on. init
removes the file with the stage once the install converged. No trust entry is written
([RHEL](./install/publication_host_rhel.md)).
