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
finish or failed, or the Bun is still denied), it now removes that rule again, or puts back the file
that was there before, and restarts fapolicyd so it no longer allows that Bun. A stopped run used to
leave the rule in place until a later run removed it. If the removal or that restart cannot be
confirmed, the message says so and gives the command to run as root
(`rm -f <file> && systemctl restart fapolicyd`).
