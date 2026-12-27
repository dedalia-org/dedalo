---
title: A restore that stops and is resumed now reports every tool permission it left out.
type: fixed
audience: admin
date: 2026-12-16
wc: WC-2026-12-13-archive-restore-chunked-resumable
---
A restored profile's permission for a tool not installed here is left out and listed in the
restore's report. When a restore stopped after some batches were written and was then run again,
the permissions left out by those first batches were listed by neither run. The stopped run now
lists them beside its stop message, and the resumed run's report includes them with its own.
