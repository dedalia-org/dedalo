---
title: Publication host init checks what only you can install before it asks anything
type: fixed
audience: admin
date: 2026-11-30
---
On a host without `polkitd`, the guided install of a publication host asked three questions,
then stopped to say the package was missing, and asked the same three again on the next run.
init now looks for what only you can provide before its first question and stops there, with
the command. `--questions` no longer ends at such a stop: it names it first and then lists
every question the run asks once it is done
([the questions, listed beforehand](./install/publication_host_init.md)).
