---
title: On a host with an instance installed by hand, the shared systemd templates are upgraded again.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-hand-install-sibling-judged-by-bytes
---
A shared unit template is upgraded only once every other instance on the host runs this release's
drop-ins. An instance installed with the Install by hand page has no install record, so the
installer said its record could not be read and kept the earlier template on every run, and none
of the steps it named could fix that. The installer now compares that instance's drop-ins and
manifest with what this release's Install by hand page writes for it. When they match, the template
is upgraded. When they do not, the `host_units` line and the re-render command name the files to
rewrite from the page, then `systemctl daemon-reload`.
