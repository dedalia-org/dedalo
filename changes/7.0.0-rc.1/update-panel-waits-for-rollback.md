---
title: When an update fails and the previous version is being put back, the Update panel says so and waits for it.
type: fixed
audience: admin
date: 2026-12-18
---
If a step failed after the restart, the server kept answering while it waited for the previous version to be put back, about 15 minutes. After two minutes the panel reported that the server did not come back and stopped watching. It now says that the previous version is being put back, keeps watching, and reports the rollback when it happens, or that it did not happen.
