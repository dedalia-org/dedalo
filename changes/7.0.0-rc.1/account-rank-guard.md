---
title: A user manager who is not an administrator can no longer change an administrator's password, username, recovery email or other account settings.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-17-account-rank-guard
---
A profile that grants write access on the Users section, given to a departmental user manager, also let
that manager change the password, username or recovery email of a global administrator who shared one of
their projects — and so log in as that administrator. Now the account fields that carry a person's
credentials or authority (active, username, password, recovery email, administrator and developer flags,
profile, record allow-list, AI spend limits) are read-only for a writer when the account outranks them:
a global administrator outranks a developer, and a developer outranks everyone else. Global
administrators keep full control over every account (root's password is still changed only with
`bun run root:password`).
