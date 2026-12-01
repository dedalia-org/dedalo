---
title: Listing the publication host's questions no longer restarts fapolicyd
type: fixed
audience: admin
date: 2026-12-01
---
On a RHEL-family publication host with fapolicyd running, `install.sh … -- --questions` restarted
fapolicyd twice: once to admit the Bun it stages for the listing, and once to put the rules back
afterwards. The listing is meant to change nothing on the server. It now has fapolicyd reread its
rules with `fagenrules --load`, and the same fapolicyd process keeps running. The listing checks
that fapolicyd really read them each time. fapolicyd is restarted only where that does not work
(`fagenrules` missing or failing, or the check still failing a few seconds later), and then also
to put the rules back. Every line says which way it went. A run that installs now does the same
(see *Installing the publication host no longer restarts fapolicyd*).
