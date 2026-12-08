---
title: The guided publication-host install's stop screen asks nothing it did not ask, and quotes the command to run again.
type: fixed
audience: admin
date: 2026-11-30
---
When `provision init` stopped before its first question (MariaDB not installed yet, say), it
printed its report twice, said that decisions *need your decision* although nothing was asked,
listed `setfacl` lines for the agent's account before that account existed, and described the
command to run again instead of giving it. The stop now lists only what you must do by hand,
says which questions come next, and ends with your own `install.sh` command, quoted, to copy
whole. The `setfacl` lines for the agent's account are printed once the run has created it.

Whether the agent can read the work system's media directory is now asked of the system itself,
so an access list that grants it counts (on Ubuntu 26.04 it did not).
