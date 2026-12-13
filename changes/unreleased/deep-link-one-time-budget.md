---
title: Opening a record's link no longer waits twice when its position in the list cannot be found quickly.
type: fixed
audience: user
date: 2026-12-11
---
When a link to a record opens the edit page, the server looks up where the record sits in the user's last list, so that "previous" and "next" work. That lookup has three seconds. When the user's last list was slow to search, the server then tried the whole section with another three seconds, so the page could wait about six seconds before it opened. The lookup now has three seconds in total. When they run out, the record opens on its own at once.
