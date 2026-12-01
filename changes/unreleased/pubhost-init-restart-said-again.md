---
title: Publication-host init repeats the Dédalo restart it cannot see
type: fixed
audience: admin
date: 2026-12-01
---
Where no service runs Dédalo, `provision init` adds the Dédalo account to the agent's group and
says to start Dédalo again from a new login. When the install finished on a later run, that run
said nothing more, and the work system's panel kept showing the host as unreachable. Every later
run that finishes now says it again on its last screen, and says why init cannot check it: no
service runs Dédalo, so init has no process of it to look at.
