---
title: A restart right after a save no longer leaves automatic lists out of date.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-durable-observer-obligations
---
Saving a record also updates the automatic lists that depend on it (for example a thesaurus term that lists every object indexed with it). That update runs just after the save is committed. If the server restarted at that moment (an update, a crash, a stop that outlasted the shutdown grace), the update was lost and the lists stayed out of date until someone ran the observer reconcile. Each pending update is now recorded with the save itself, in the new *Pending tasks* section (read-only), and removed once it has run. A pending update that a restart interrupted runs again when the server starts, and a graceful stop waits for the updates in progress. An update that keeps failing stays listed there, with its last error, after five attempts. The table behind the section, `matrix_pending_task`, is created automatically on the first start after the update.
