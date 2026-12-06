---
title: The manual install runs root commands one sudo line at a time, never in a root shell.
type: security
audience: admin
date: 2026-12-06
---
The hand-install page no longer opens a root shell. Every command that needs root is its own
`sudo` line, and only the exact command shapes the page shows run as root. Git clones and checks
out the release as you; root only copies the result. Health probes over the instance socket run
as the instance's service user (`sudo -u <user> curl …`), not as root. The variables every later
command uses are set once, in one block near the top of the page.
