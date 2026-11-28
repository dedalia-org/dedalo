---
title: Imports refuse columns and map entries that are not fields of the target section.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-import-section-membership
---
A CSV import whose column map pointed a column at a field of ANOTHER section (for example a map
reused from a different section) was refused by the check step but, when run anyway, wrote that
column into the records as hidden data that no form, list or publication shows. A MARC21 or
Zotero configuration with a map entry pointing at another section's field did the same. The
import now refuses the whole file before writing anything, naming each column or field that does
not belong to the section. Fields the section stores without showing them in its form (fields
kept in a hidden box, such as a code field) and the record information fields (for
administrators) are still accepted. Fix the column map or the configuration and import again.
