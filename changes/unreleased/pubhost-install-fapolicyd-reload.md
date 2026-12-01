---
title: Installing the publication host no longer restarts fapolicyd
type: fixed
audience: admin
date: 2026-12-01
---
On a RHEL-family publication host with fapolicyd running, every `install.sh --source` or `--kit`
run stopped and started fapolicyd once or twice: to admit the Bun it stages, to withdraw that rule
again, and when init installed the site's Bun. While fapolicyd was stopped, for up to a second
each time, nothing on the server was checked. `install.sh` and init now have fapolicyd reread its
rules with `fagenrules --load`, and the same fapolicyd process keeps running. Each time they check
that fapolicyd really read the change. Only where that does not work (`fagenrules` missing or
failing, or the check still failing after 5 seconds) is fapolicyd restarted instead, and a line
says so and why. A check that gets no answer within 5 seconds (fapolicyd not responding) stops
the run, says that the change is not confirmed, and does not restart fapolicyd. Before, init
could wait about 20 minutes and then restart it. When an earlier rule file is put back, it is
not checked against this run's Bun, so it no longer causes a restart.

Two smaller changes to the same runs:

- When init refuses the command line (exit 2, for example a `--decide` option the decision does
  not offer), `install.sh` now prints the command to run again (`then re-run:`). If the command
  had `--decide` options, the printed command leaves all of them out, and the line says so: the
  run then asks those questions and shows their options, so the command works as printed. Every
  other argument is kept exactly. Such an option can only be checked by init, after the source
  is staged: the run then leaves fapolicyd's rules as they were.
- A run that stops (refused, failed, or stopped with Ctrl-C) now removes the stage directory it
  made under `/var/lib/dedalo_publication_host_init/<instance>/`. It is kept only when init kept
  its rule file for another run, or when undoing the rule could not be confirmed.
