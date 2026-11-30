---
title: Recalculated fields finished after a restart are now dated at the moment they are written.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-replay-stamps-drain-time
---
When a recalculation owed to a save could not finish, the server completes it at its next start.
That late recalculation was dated at the original save, so a record edited in the meantime
showed an older modification date and its history listed the recalculated value before the
later edit. It is now dated when it actually runs; it still names the person whose save caused
it.
