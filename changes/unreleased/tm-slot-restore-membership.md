---
title: Restoring from the Time Machine no longer writes data frames into fields the section does not have.
type: fixed
audience: user
date: 2026-11-30
wc: WC-2026-11-30-tm-slot-restore-membership
---
A value restored from the Time Machine also brings back its data frames, such as ratings and
qualifiers. An old history entry could name a frame field that the record's section does not
have, and the restore wrote it anyway, as hidden data no form shows. Such a restore is now
refused, as restoring the value itself already was, and nothing is written.
