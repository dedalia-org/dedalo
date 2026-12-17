---
title: A database-version build refused because another build is running no longer deletes that build's work file.
type: fixed
audience: admin
date: 2026-12-17
---
Only one install-seed build may run at a time on a database cluster. A second build that was refused at that point still deleted the shared `.part` file on its way out, so it could destroy the running build's work in progress. A refused build now touches nothing.
