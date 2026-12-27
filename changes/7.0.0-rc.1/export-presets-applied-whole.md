---
title: Export and search presets are applied as they were last saved.
type: fixed
audience: user
date: 2026-12-23
---
Applying a preset again after *Save changes* brought back its previous version, and the next save wrote that old version over the new one. A preset applied while the remembered columns were still loading mixed both, and so did one applied just after adding a column by hand; a quick second tap on **+** listed that column twice. A preset that could not be read left the whole tool dimmed, and an empty one removed the chosen columns. Print templates are also read again each time. When you open Export for the first time on a section, your own *Default* preset comes before another user's public one. *Save changes* after creating a preset always writes to that new preset.
