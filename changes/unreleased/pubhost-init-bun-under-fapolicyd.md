---
title: The guided publication-host install now installs its Bun on a server where fapolicyd runs.
type: fixed
audience: admin
date: 2026-11-30
---
On a RHEL-family server with fapolicyd running with its default rules, the first run of
`provision init` stopped at `bun.install`: fapolicyd did not let the Bun it had just unpacked
run, nor the same Bun at its final place, because the instance's own rule file is written
later in the same run. The message blamed the C library ("may need a newer glibc"). init now
rewrites the guided install's own rule file
(`/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-<instance>.rules`) before either Bun runs, and
restarts fapolicyd so it has read it: the unpack directory (root-only, `0700`) and the Bun's
final directory (only to run; it must be root's all the way up and hold only Bun). A denial
that still happens names fapolicyd and that file.

That rule file is now for one run only. init removes it as the run ends, however it ends: a
finished install, a refusal or failed step, Ctrl-C at any question, and also the listing of the
questions (`--questions`), which until now left it loaded while saying nothing was changed.
The next `sh install.sh` writes it again.
