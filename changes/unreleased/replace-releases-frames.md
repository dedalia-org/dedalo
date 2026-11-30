---
title: Replacing or clearing a field now also removes the qualifiers attached to the values it drops.
type: fixed
audience: user
date: 2026-11-30
wc: WC-2026-11-30-replace-releases-frames
---
Deleting one value of a field also removed the extra information attached to it (its role,
certainty or label). Replacing the whole field — a CSV import in replace mode, select all or none
on a checkbox list — or clearing it left that information behind, where it could later attach
itself to a different value. Replacing and clearing now remove it too, and apply the same delete
rule a single deletion applies.
