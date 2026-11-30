---
title: A publication host's fapolicyd rule file that was written but never loaded is loaded by the next run
type: fixed
audience: admin
date: 2026-11-30
---
On a host with fapolicyd, the guided install writes the instance's rule file and then has
fapolicyd load it. When a run stopped between the two, or `fagenrules --load` itself failed
(a mistake in another rule file, for instance), the next run found the file right and asked
fapolicyd for nothing, so the agent stayed denied while the message said to run again. The
install now records a load only once it succeeded, and asks for it, and for the polkit
restart that follows it, until it did
([fapolicyd](./install/publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).
