---
title: The start-up log says the truth about media the engine serves itself.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
On a server where no media access mode had been chosen, setting `MEDIA_DEV_ROUTE_ENABLED=true`
made the log say that media protection was configured and that the engine never serves media,
while the development port was serving it to every logged-in user. The line now follows the
decision itself: who is served, on which listener, and that no per-record permission applies.
The manual is corrected too: `true` reaches the production socket only where protection is
switched off with `DEDALO_MEDIA_ACCESS_MODE=false`. Nothing changes in what is served.
