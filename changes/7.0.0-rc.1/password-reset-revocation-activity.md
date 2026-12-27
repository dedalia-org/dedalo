---
title: Password resets and ended sessions are recorded in Activity.
type: added
audience: admin
date: 2026-12-10
---
Self-service password resets and the system ending a user's sessions left no trace
in Activity. Now:

- every request for a recovery code is recorded (**Login** row, anonymous, with the
  identifier typed and what happened — code sent, no matching account, throttled),
  and so is every refused code;
- a completed reset is recorded as a **Save** on the user's password, by that user;
- whenever an account's sessions or pending recovery codes are ended — the account
  deactivated or deleted, its password changed, its admin rights removed — a
  **Logout** row names the account, who caused it and how many sessions ended.

Never the code or the password. See [Logger](./core/system/logger.md).
