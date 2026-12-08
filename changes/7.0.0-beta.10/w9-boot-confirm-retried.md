---
title: The new code's start-up confirmation is retried until the database answers.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
After a code update or a code restore, the server confirms the new code once it is up and the database answers. That check used to run once: if the database was slow for two seconds at start-up, the update stayed unconfirmed while the server ran normally, and any later problem (a database restart, a hang) made the supervisor roll back a healthy update or restore. The check is now retried until the database answers. See [Updates](./administration/updates/index.md).
