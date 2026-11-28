---
title: Setting a term's parent in its edit form now checks the new parent the way a move does.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-save-parent-link-authz
---
Moving a term in the thesaurus tree already required permission to edit the
new parent's thesaurus, and refused a parent that no tree can show the term
under. Setting the parent from the term's own edit form skipped both checks.
A user who could only read another thesaurus could still hang a term inside
it, or hang it somewhere it then disappeared from every tree. Both edits now
follow the same rules. Parents a term already has are not checked again, so
saving a term never removes one.
