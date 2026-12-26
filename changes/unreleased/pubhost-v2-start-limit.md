---
title: On a publication host, the Publication API v2 can be started again 40 seconds after a crash loop, not five minutes.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When a release of the API v2 could not start, systemd stopped trying after five starts and then refused every start for up to 300 seconds, also the one that puts the previous release back. The period is now 40 seconds, and no `systemctl reset-failed` is needed. A service that fails more slowly is retried without end. `provision apply` writes the new unit.
