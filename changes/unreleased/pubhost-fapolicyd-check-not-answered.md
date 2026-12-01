---
title: The publication host installer no longer reports an unanswered fapolicyd check as a denial
type: fixed
audience: admin
date: 2026-12-01
---
On a RHEL-family publication host with fapolicyd running, `install.sh` checks whether fapolicyd lets
the Bun it hands over to read its own code. Each check now has a time limit (5 s), and so does each
fapolicyd restart (300 s, as in the work system's installer). A check that does not answer in
time used to be reported as "fapolicyd still denies …", and on the first check the installer then
wrote a rule file and restarted fapolicyd for a denial nobody had seen. It now stops and says that
the read is NOT confirmed, before it changes anything, and names what to read
(`systemctl status fapolicyd`, `ausearch -m fanotify -ts recent`). A restart that does not finish in
time is reported as "fapolicyd did not restart (within 300 s)".

When the installer stops after writing the rule that lets its staged Bun run (the restart did not
finish or failed, the Bun is still denied, the setup step never starts — a Bun that cannot run or a
missing binary, said as "init did not start" — or the run is
interrupted with Ctrl-C, TERM or a dropped session before the setup step starts), it now puts rules.d back as it was before the run: it removes that rule, or puts back the
file of that name that was there before, and restarts fapolicyd. A stopped run used to leave the rule
in place until a later run removed it. If the rule could not be written in the first place, the
installer says that nothing was changed and does not restart fapolicyd. If this cannot be confirmed, the message says so and gives
the command to run as root. When an earlier file could not be put back, its text is kept next to
the installer's working directory, the command restores it from there, and the installer refuses
to run again, saying why, until that is done.
Once the setup step has started, an interruption reaches the setup step itself. When the setup
step ends, however it ends, the installer checks rules.d: if the rule (or the copy of the file it
replaced) is still there and the setup step did not say it keeps it on purpose, the installer puts
rules.d back as it was and says so. If it cannot confirm that, the run ends with status 3 even when
the setup step itself succeeded. When the setup step keeps it on purpose (another run of the same
instance is using it), the installer prints the setup step's reason and leaves it.
