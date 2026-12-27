---
title: On a publication host, *Roll back API* goes back to a release that worked.
type: fixed
audience: admin
date: 2026-12-23
---
The agent could offer as the previous release a directory left by an install that never finished, or a release that had failed its health check. Both are now left out. When systemd refuses a restart because the service failed too often, the agent asks again within its time limit, so the working release comes back by itself.
