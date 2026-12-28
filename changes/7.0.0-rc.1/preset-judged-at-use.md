---
title: Layout presets only show what the user applying them may read.
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-preset-judged-at-use
---
A section layout preset replaces the section's default columns and targets. It used to be applied exactly as stored, so a shared preset could configure fields or sections for users who have no permission on them. Now each field and section a preset names is checked against the user who opens the section, not the preset's author. Fields the user may not read are left out. A field shown for several sections is kept for the sections where the user may read it. Sections the user may not read are left out too, and if none of the preset's sections is readable the preset is not used. A preset that filters on a field the user may not read is not used either. When a preset is not used, the section shows its default layout.
