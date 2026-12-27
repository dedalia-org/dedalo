---
title: A reconcile check says "agree" only when it judged everything.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
In *Maintenance → Reconcile status*, a check could answer "OK. The two stores agree" when it had not compared anything:

- a section, tld or host mistyped in the scope box matched no record. The answer now names the value that matches nothing. A mistyped publication host was even answered "Unknown reconcile", as if the row you pressed did not exist;
- records or sections that could not be read or ranked were only in the detail of the report. They are now counted in the sentence, after "unresolved".

A check of a report-only reconcile also ended with "Run with apply to repair", although it can never be applied there. It now gives the reason and the way to repair it, and a check of a root-only one says that only root can apply it.

The same holds outside that page. After a data restore, a check that could not judge something is reported as held, and the media copy to the publication hosts waits for it. `bun scripts/reconcile.ts run` prints what it did not judge or repair and exits 2 (it exited 0); `list` says which checks are root-only in Maintenance and which are never applied there, and why.
