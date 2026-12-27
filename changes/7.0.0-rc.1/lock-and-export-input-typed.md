---
title: A record number written another way no longer makes a second lock; a stray null character no longer breaks an export.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-10-23-lock-section-tipo-grammar, WC-2026-11-30-jsonb-unstorable-strings
---
The edit lock of a record is addressed by its plain number only, so two users cannot both hold the same field under two spellings of it. Exporting a search whose text holds a null character answers *invalid data* (400), as the search itself does, not an internal error.
