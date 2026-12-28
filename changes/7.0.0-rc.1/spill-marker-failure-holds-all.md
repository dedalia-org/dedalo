---
title: A very large save whose follow-up bookkeeping fails now postpones all its automatic updates.
type: fixed
audience: admin
date: 2026-12-16
wc: WC-2026-12-13-obligation-ledger-spill
---
A single operation that changes more than 1000 records keeps most of its pending automatic updates
in the database. If reading them back after the save fails, for example on a lost connection, the
updates of the first 1000 records still ran, without knowing what the other records had saved, and
could empty a field the same operation had just filled. Now none of the operation's automatic
updates runs in that case. All of them run at the next server start, or when the observer
reconcile script is run. The `observers_obligation_group_left` counter still records the failure.
