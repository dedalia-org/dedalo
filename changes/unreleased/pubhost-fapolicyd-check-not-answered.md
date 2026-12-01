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
