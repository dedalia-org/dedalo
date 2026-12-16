---
title: One related-records list that fails to update no longer stops the others from updating.
type: fixed
audience: admin
date: 2026-12-16
---
When saving a record updates several automatic "related records" lists, an error in one of them
used to stop all the ones after it, which then stayed out of date. Now each list is updated on its
own: a failure is logged with the record it concerns and counted in `observers_propagation_failed`,
and the rest still update. The failed update is kept for a later retry, and another server instance
on the same database can now retry it at its next start without waiting for the first one to stop.
