---
title: Restoring a term's parent from the Time Machine now checks the parent the way a move does.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-tm-restore-parent-link-rule, WC-2026-11-28-duplicate-parent-link-rule
---
Moving a term, or setting its parent in the edit form, already required
permission to edit the new parent's thesaurus and refused a parent no tree can
show the term under. Restoring from the Time Machine skipped both checks: an
old history entry could put a term back inside a thesaurus the user can only
read, or somewhere it then disappeared from every tree. Restoring a value, a
whole record or a deleted record, and reverting a bulk process, now follow the
same rules. Parents the term still has are not checked again.
Duplicating a term follows them too: the copy may only keep parents the user
can edit and that a tree shows it under.
