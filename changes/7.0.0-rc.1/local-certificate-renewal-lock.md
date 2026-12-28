---
title: A power loss no longer blocks the renewal of the local certificate.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The renewal left a lock behind that names a process number. After a restart another program could have that number, and every renewal was refused until the certificate expired. Two runs could also take over the same abandoned lock. The refusal now names the lock and how to clear it.
