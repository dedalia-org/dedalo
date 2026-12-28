---
title: A list keeps paging when its record count fails, and counts again after a delete
type: fixed
audience: user
date: 2026-12-18
---

- When the server cannot count a list's records, the paginator shows *?* as the total and the next page stays reachable. Before, it said *0 to 0 of 0* beside the visible rows and paging was disabled.
- Deleting a record while the list was still being counted no longer leaves the old total on screen.
