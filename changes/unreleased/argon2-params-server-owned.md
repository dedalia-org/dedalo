---
title: A stored password hash must use the server's Argon2 parameters, and a login never runs a hash above a fixed cost
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-argon2-params-server-owned
---
A password hash carries its own cost settings, and every later login check pays that cost. Any user
could store a hand-made hash with an enormous cost as their own password; a handful of anonymous
login attempts for that account could then stall or crash the server for everyone. Now the cost is
the server's choice: saving or restoring a hash with any other settings is refused (the save names
the rule `hash_parameters`), a login never checks a stored hash above a fixed ceiling (it answers
as a wrong password and counts against the login throttle), and an older hash within the ceiling —
for example one created by an earlier Dédalo version (t=4) — is rewritten with the current settings at the
account's next successful login. See [the password component](./core/components/component_password.md).
