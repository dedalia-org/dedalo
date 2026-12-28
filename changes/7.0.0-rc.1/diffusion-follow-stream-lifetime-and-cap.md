---
title: A publication progress window now reconnects every 15 minutes, and one user can have at most 4 open at once.
type: changed
audience: admin
date: 2026-12-18
wc: WC-2026-12-18-diffusion-follow-stream-lifetime-and-cap
---
Each open publication progress window (the progress bar of a publication, and the maintenance
panel's live queue) keeps reading from the database for as long as it is open. Nothing ended one
whose browser tab had gone away without saying so, and one user could open any number of them. A
progress window's connection now ends after 15 minutes, as the live queue's already did. Its last
message says the publication is still running and asks the window to reconnect. One user can have
at most 4 such windows open at once. A fifth is refused with a message that says so, and a
publication started from it is not queued. Closing a window frees its place. Opening the publication panel again shows the last report of the runs that have ended without taking one of the 4 places.
