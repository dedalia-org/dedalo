---
title: Ctrl-C at a question of the publication host's guided install stops the install
type: fixed
audience: admin
date: 2026-11-30
---
Pressing Ctrl-C at a question of `provision init` left that one question unanswered and showed
the next one; after the last, init refused the run for want of decisions. Ctrl-C now stops init
at once: no later question is asked, nothing is changed after that point, the journal records
where it stopped, and the exit code is 130. Running the same command again goes on from what
the server shows then ([exit codes](./install/publication_host_init.md#exit-codes-and-flags)).
