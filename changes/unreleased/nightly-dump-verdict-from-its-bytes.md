---
title: The nightly backup deletes a dump only when its own bytes are damaged.
type: fixed
audience: admin
date: 2026-12-24
---
The backup script reads each new dump back. When the reading program itself was stopped (no memory, a disk error), the script deleted a complete dump and reported it as damaged. It now keeps such a dump, with the ending `.part`, and the run fails with the reason. On a host in another language than English the script did not recognise a damaged leftover dump, so interrupted dumps kept their disk space for ever; it now does.
