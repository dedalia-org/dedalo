---
title: A password hash is no longer handed out by the raw read or the raw export
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-09-30-password-hash-never-served
---
A user's stored password hash was already hidden on the record page, but three doors still returned
it: the raw read of a record or field, the "Dédalo raw" export of the users section, and the
search-object (SQO) test console in the maintenance area, which showed the stored rows to every
global administrator. Anyone with read access to the password field — not only administrators —
could take the hash away and attack it offline. All three now return the same fixed mask as the record page, for every user including
root. Importing and restoring passwords are unchanged. See
[the password component](./core/components/component_password.md).
