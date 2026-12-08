---
title: A Publication API v2 trial boot left running by an interrupted release install is now stopped before its folder is removed.
type: fixed
audience: admin
date: 2026-11-30
---
To check a new v2 release, the publication agent starts it on a spare local port and stops it again. If the agent was killed in between, that trial copy kept running, holding a port, memory and database connections, and the next install deleted its folder while it ran. The next install now finds such trial copies through systemd and stops them first.
