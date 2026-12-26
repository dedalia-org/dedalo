---
title: One user can have at most four site builder agent views open at the same time.
type: changed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-site-builder-session-streams-per-user
---
Every open view of an agent session keeps a connection to the site builder and reads the
session's history again, and nothing limited how many one user could open. The fifth is now
refused with a message that says so; close one of the others and it opens. The agent's work is
not affected.
