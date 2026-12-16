---
title: Restoring a whole record from the Time Machine no longer reuses the ids of values added since.
type: fixed
audience: user
date: 2026-12-16
---
Restoring an older version of a whole record put back that version's internal numbering of each field's values. The next value added to such a field could then receive the id of a value added — and removed — after that version, and a qualifier recorded for the removed value in the field's history could later be attached to the new one by a field-level restore. The restore now keeps the numbering where it is, so a new value always receives an id never used before.
