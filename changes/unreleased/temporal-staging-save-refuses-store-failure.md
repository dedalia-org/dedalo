---
title: A staging field (search or tool form) no longer loses picks when two saves overlap, and refuses a save its store could not keep.
type: fixed
audience: user
date: 2026-12-20
breaking: false
wc: WC-079
---
Two saves of the same staging field arriving together each kept their own pick and could
drop the other one's. The read and the write of the staged set now run as one locked step,
so both picks survive. When the field keeps changing while a save is being applied, the save
is refused with "The field kept changing while it was being saved. Please try again" and
nothing is written.

When the staged set could not be read, the save used to replace every staged pick with the
page the form was showing. When it could not be written, the save still reported success,
and the next reload showed the older value. Both cases now refuse the save with an error,
and the staged set stays as it was.
