---
title: Changing an account's password, or deactivating or deleting it, also stops its background jobs.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
A bulk change, an import, an export or a publication kept running with the rights of an account after you had cut its access, until it finished or you restarted the server. Every waiting or running job of the account now stops at its next step; what it had already written stays, and the activity log says how many were stopped. A running turn of the site builder's agent in a conversation of that account is stopped too. The same happens to a user's own jobs when they change their own password, although they stay logged in: wait for a running import first. `bun run root:password` stops root's jobs too, those of the server within a minute.
