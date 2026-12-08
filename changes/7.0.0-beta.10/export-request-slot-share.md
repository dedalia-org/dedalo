---
title: One user can no longer block everyone else's exports by keeping several exports open.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-export-request-slot-share
---
The server runs only a few exports at once. One user could take all of them with exports read
very slowly, and every other user's export was then refused or kept waiting. Each user can now
run one export at a time from the export window; a second one is refused until the first ends.
An export streamed to the browser also stops after one hour: run very large exports as a
background export instead.
