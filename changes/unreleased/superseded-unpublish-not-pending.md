---
title: A restored record no longer shows an unpublish as pending
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-dd1758-superseded-owes-nothing
---
When a deleted record is restored before its pending unpublish is retried, the unpublish is set aside. The record's inspector kept showing "unpublish pending", and the pending count in Maintenance → Diffusion kept counting it, although nothing would ever be retried. Both now treat it as settled: the inspector shows the record's previous publication state, and the count includes only unpublishes that are still owed.
