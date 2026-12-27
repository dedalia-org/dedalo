---
title: A request that waits for a busy website gives up after 30 seconds.
type: changed
audience: developer
date: 2026-12-18
wc: WC-2026-12-18-harvest-foreground-wait-limit
---
Dédalo asks one website one thing at a time, so a tool request could wait in line for minutes behind somebody else's. A request whose caller is waiting for the answer is now refused with `rate.limited` after 30 seconds in line, or at once when the website itself asked for a longer pause, and nothing is sent to the website. Work that runs in the background, as the auction and bibliography previews do in the application, still waits for its turn without a limit. One person has at most five requests in a website's line at a time, so one user's many requests no longer keep everybody else out; the rest wait their turn within the same 30 seconds.
