---
title: The wiped-filter and portal-order reconcile applies now write as the operator who pressed them.
type: security
audience: admin
date: 2026-12-17
breaking: false
---
In Maintenance › Reconcile, applying `wiped_filter_projects` or `portal_declared_order`
wrote every repaired record as the superuser: the Time Machine named root, and the write
was not checked against the operator's own grants. Both applies now write as the
operator, and each record is checked against that operator's write permission on it; a
record the operator may not write is reported as failed with its reason, not written.
