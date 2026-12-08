---
title: Checking a hierarchy no longer renames a root term in a section the user may not edit.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-hierarchy-root-name-write-grant
---
When a hierarchy is checked, its root term is given the hierarchy's name if it has none. If the
hierarchy pointed at a section that is not its own, that name was written into a record of that
section even when the user had no right to edit it, and without leaving a history entry. Now the
name is written there only if the user may edit that term, with a normal history entry;
otherwise the root is left unnamed and the check says why.
