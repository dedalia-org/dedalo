---
title: Hierarchy checks and repairs only look into sections you may read, and maintenance repairs are recorded under the user who ran them.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-hierarchy-foreign-target-read-judged
---
A hierarchy may declare a section that is not its own as the home of its terms or models. Checking
or repairing such a hierarchy (the hierarchy tool's *Inspect*, the repair, the reconcile from
Maintenance) used to look into that section with full rights, whoever ran it, and could show or link
record ids of a section the user may not read. It now looks only into what the user may read: a
section they cannot read is reported as *not inspected* and left as it is, and a root record they
cannot see is never dropped.

The Maintenance buttons that write records (*Run reconcile* with apply, *Sync active status* in the
hierarchy export panel, *Rebuild user stats*) now record their changes in the Time Machine under the
user who pressed them, instead of the superuser.
