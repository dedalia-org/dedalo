---
title: Pressing Generate twice on a hierarchy no longer creates two root terms.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-hierarchy-ensure-serialized
---
The hierarchy tool's Generate button (and the installer's activation) checks the
hierarchy and creates whatever is missing, including the root term the thesaurus tree
hangs on. Two runs at the same time on the same hierarchy, for example a double click,
could each find the terms section empty and each create a root, leaving two roots and a
"root ambiguous" warning on every later check. Now each run locks the hierarchy record
first and does all of its work in one database transaction: a second run waits for the
first and keeps the root it created. An error during a run undoes that run's changes.
The same holds across two hierarchy records that point at the same terms section, and
for a term being created in that section at the same moment: the run waits and links
the existing term.
