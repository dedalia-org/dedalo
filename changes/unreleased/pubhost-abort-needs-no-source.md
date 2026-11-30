---
title: Forgetting a publication-host install's kept answers no longer needs the source
type: fixed
audience: admin
date: 2026-11-30
---
After a first `provision init` run that failed, `sh install.sh <instance> -- --abort` (as the
[guide](./install/publication_host_init.md#a-run-that-did-not-finish-keeps-your-answers) shows it)
was refused with *no --source and no rerun.env*: it worked only with `--source` and `--draft` again.
`--abort` now needs only the instance, whatever state the earlier run left: `install.sh` removes the
kept answers itself, names the runs they came from (or says the file held none, or that it could
not read it — then it quotes no time), in init's own words, and changes nothing else. It is refused, and
says why, with `--source`, `--kit`, `--draft` or another init flag.
