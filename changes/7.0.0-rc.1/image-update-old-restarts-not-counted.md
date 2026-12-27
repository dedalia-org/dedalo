---
title: A container restart from before an image update no longer counts against it.
type: fixed
audience: admin
date: 2026-12-23
---
The image updater reads how often Docker restarted a container to see that it stays up. Docker keeps that number for the life of the container. When a rollback found the engine container unchanged, a crash from weeks before made it report *rollback failed* over a healthy engine. Only restarts since the updater's own step count now, for the engine and for nginx.
