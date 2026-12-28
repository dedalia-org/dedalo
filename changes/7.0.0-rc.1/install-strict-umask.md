---
title: The installer works on servers whose administrator account keeps new files private.
type: fixed
audience: admin
date: 2026-12-23
---
On a server whose root login uses a strict umask (`027` or `077`, common in hardened systems), the
production install stopped half-way: the release archive and the folder of the runtime were readable
by root alone, and the service user could not open them. The installer now sets its own umask. Files
that hold secrets are still private.
