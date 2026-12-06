---
title: The dataframe integrity fix no longer removes frames saved before their item, and every removal is recorded in the history.
type: fixed
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-dataframe-orphan-fix-law
---
The *Dataframe pairing integrity* maintenance check counted every frame without a matching
item as an orphan. A frame saved before its item counted too, although the Time Machine
treats it as valid and restores it. The check now counts a frame as an orphan only when the
history shows that its item existed and was deleted. Frames saved before their item are
reported apart and kept.

The fix also checks each frame again just before removing it, so a frame whose item was
restored after the check stays. Each removal now writes a history row under the main
component that names who ran the fix, and updates the record's modification stamp.
