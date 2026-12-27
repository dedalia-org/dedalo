---
title: Several servers on one database no longer redo each other's pending background repairs.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-11-28-durable-observer-obligations
---
After a save, the server records the follow-up repairs it still owes (refreshing values other records show) and works them off in the background; at start it finishes the ones a crashed server left behind. A server starting while another one was still running on the same database — a rolling restart, a second instance — treated that server's unfinished work as abandoned and ran it a second time. Each server now marks the work it owns and holds a sign of life in the database for as long as it runs; a starting server takes over only the work of a server that is really gone, and two servers can no longer take the same item. Each server keeps one extra database connection open for this.
