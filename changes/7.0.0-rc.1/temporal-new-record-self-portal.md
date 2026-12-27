---
title: The '+' button of a new, unsaved record no longer leaves an unlinked record behind.
type: fixed
audience: user
date: 2026-12-17
breaking: false
---
On a record that is still being filled in (not saved yet), the '+' button of a field that links records of the same section failed with an error when that section was empty, and the record it had just created stayed in the section, linked to nothing. Choosing that section's first record in such a field was also silently ignored. Both now work. When one save creates several records and a later step is refused, none of the records it created is kept.
