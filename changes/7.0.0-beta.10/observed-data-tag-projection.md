---
title: Symbol tags in a text can no longer create false indexations or block the mirror that lists them.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-observed-data-tag-projection
---
The field that lists the symbols tagged in a text (for example a coin legend) copied everything
written inside each tag. A tag could therefore pretend to be an indexation, which then appeared in
thesaurus indexation lists and could not be removed. Only the record a tag points to is copied
now, and only when the field may point to that kind of record. A tag with an impossibly large
record number no longer breaks the field for good, and the observer repair tool now reports such
a record by name and keeps going instead of stopping.

A record whose observer mirror could not be recomputed during a reconcile is no longer reported as
reconciled. The maintenance report and the post-restore summary list the step as held, and the
update message names how many records failed.
