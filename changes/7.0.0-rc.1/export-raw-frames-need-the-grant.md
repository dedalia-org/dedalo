---
title: A raw export no longer includes the frames of a component the user cannot read.
type: security
audience: admin
date: 2026-12-23
wc: WC-2026-08-09-export-raw-dataframe-own-column
---
Several components can keep their frames (ratings, roles, uncertainty) in the same place. A `dedalo_raw` export of one of them also wrote the frames of the others, even those the user has no permission to read. Those frames are now left out; an administrator still exports all of them.
