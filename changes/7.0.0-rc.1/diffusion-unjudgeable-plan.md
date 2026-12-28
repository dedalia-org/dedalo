---
title: A publication whose configuration does not compile no longer unpublishes the records it keeps public.
type: fixed
audience: admin
date: 2026-12-17
wc: WC-2026-12-17-diffusion-unjudgeable-plan
---
A diffusion element can mark a whole table as publishable, so its records are published without their own publication flag. When that element's configuration stopped compiling (an error anywhere in it, for example after an ontology update), the pending-unpublish retries and the public-tier reconcile judged those records by their flag alone. They then removed the records' published rows, media markers and files. Now nothing is removed while the configuration cannot be read: the pending unpublish waits, and the reconcile lists the table under `unjudgeable` instead of comparing it. A deleted record is still withdrawn, because no configuration publishes it. Fix the element and the next run judges the rest normally.
