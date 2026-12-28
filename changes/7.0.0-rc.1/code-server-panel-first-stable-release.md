---
title: The code-server panel no longer calls the first stable release useless.
type: fixed
audience: admin
date: 2026-12-23
---
With `7.0.0-beta.N` running, the panel warned that `7.0.0` was not installable and showed it as offered to nobody. It now compares the release versions, and lists what a prerelease and a developer build of the running version are offered. The check that the download address answers also runs on a server that has published only prereleases.
