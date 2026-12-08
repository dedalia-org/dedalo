---
title: The Spain, France, Cuba and Georgia toponymies install without terms that had more than one parent.
type: fixed
audience: user
date: 2026-12-08
---
The vendored toponymy data for Spain (`es1`), France (`fr1`), Cuba (`cu1`) and Georgia (`ge1`) held terms that pointed to more than one parent, so they showed under several branches of the thesaurus tree. Each term now has its own single parent. Spain and France also ship their model sections (`es2`, `fr2`). An installation receives the corrected data when it installs or re-imports these hierarchies.
