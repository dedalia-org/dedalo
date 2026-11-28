---
title: Saving and propagating refuse a field that does not belong to the record's section.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-save-section-membership
---
A save, or a "Propagate component data" run, that named a field of ANOTHER section was accepted
for an administrator and wrote that field into the records as hidden data that no form, list or
publication shows; a propagate run did it to every matched record. Every save now refuses such a
field before writing anything, naming the field and the section. A propagate run whose field
does not belong to the chosen section is refused before it starts; a matched record of another
section that does not have the field is listed in the run's warnings and left untouched. Fields
the section stores without showing them in its form, the fields its own form layout names, and
the record information fields are still accepted.
