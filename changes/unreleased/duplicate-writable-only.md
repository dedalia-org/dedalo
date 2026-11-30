---
title: Duplicating a record no longer copies fields the person duplicating it is not allowed to edit.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-duplicate-writable-only
---
A duplicate copied every field of the original, including fields its author could only read. A
user manager who was not allowed to make anyone an administrator could duplicate an
administrator's account and get a new administrator account with the same profile. A copy now
leaves out every field its author cannot edit; those fields stay empty on the new record.
