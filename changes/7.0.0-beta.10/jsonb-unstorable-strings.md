---
title: Text containing characters the database cannot store is now refused with a clear message.
type: fixed
audience: user
date: 2026-11-30
wc: WC-2026-11-30-jsonb-unstorable-strings
---
Some pasted text carries a null character or half of an emoji pair. The database cannot store
either. Such text used to fail the save with an internal server error. It is now refused before
anything is written, with a message saying where the character is.
