---
title: The guided install's own fapolicyd rule file is removed however a converged run ends
type: fixed
audience: admin
date: 2026-11-30
---
On a host with fapolicyd, `install.sh` writes a rule file for the Bun it stages, and the guided
install removes it once the install converged. It did so as its very last step, after asking
whether to remove the kit. Pressing Ctrl-C at that question ended the run and left the rule
file loaded, naming a directory that no longer existed. The file is now removed however the
run ends after the install converged, and the message of that Ctrl-C says what is true then:
the install is done, the kit is left in place, and the last screen was not printed
([exit codes](./install/publication_host_init.md)).
