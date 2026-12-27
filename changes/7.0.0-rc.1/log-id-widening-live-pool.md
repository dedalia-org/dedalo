---
title: The log id widening no longer breaks database statements of a running server, and the activity and publication-ledger clean-ups keep working once log ids pass about 2.1 billion.
type: fixed
audience: admin
date: 2026-12-16
breaking: false
---
The online update that widens the time machine, activity and publication-ledger ids to 64 bits changes the type of a column the running server already uses. Afterwards some operations (a time-machine history read inside a save, a bulk import's undo record) could fail with an internal error until the server restarted. The server now renews its database connections right after the change; another server process on the same database renews its own after its first failed operation. No restart is needed. The scheduled activity clean-up, the publication-ledger clean-up and the user activity statistics also stopped working once log ids passed 2 147 483 647; they now page with 64-bit ids. The production guide's account of the update's locks is corrected: three brief exclusive locks per table, not one.
