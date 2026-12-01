---
title: Listing the publication host's questions no longer restarts fapolicyd
type: fixed
audience: admin
date: 2026-12-01
---
On a RHEL-family publication host with fapolicyd running, `install.sh … -- --questions` restarted
fapolicyd twice: once to admit the Bun it stages for the listing, and once to put the rules back
afterwards. The listing is meant to change nothing on the server. It now has fapolicyd reread its
rules with `fagenrules --load`, and the same fapolicyd process keeps running. fapolicyd is
restarted only where that does not work (`fagenrules` missing or failing, or the staged Bun still
denied a few seconds later), and the line says so. A run that installs still restarts fapolicyd
to load its rules.
