---
title: Component history and Time Machine lists show who made each change to every user who can read that history
type: changed
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-11-27-tm-history-author-visible
---
Before, a user without access to the Users section who opened the Inspector's
"Component history" or "Latest changes", or the Time Machine tool, saw the date and
the value of each change but not who made it. Now every user allowed to read a
record's history also sees the author of each change, read-only. Nothing else about
the Users section becomes visible, and users without access to the history still get
none.
