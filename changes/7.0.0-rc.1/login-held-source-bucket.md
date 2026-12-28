---
title: Logins refused during maintenance no longer lock root out of a shared address.
type: security
audience: admin
date: 2026-12-18
breaking: false
wc: WC-2026-12-18-login-held-source-bucket
---
While the system is in maintenance mode, every login but root's is refused. Those refusals
used to count against the address's failed-login limit, so staff retrying behind one
address (a museum network, a reading room) could lock out root's own login, the one that
ends maintenance, and everybody's logins after it. They are now counted on their own
limit, `LOGIN_HELD_SOURCE_MAX_ATTEMPTS`, which by default takes the value of
`LOGIN_SOURCE_MAX_ATTEMPTS`. Callers the server sees with no address (on the local socket,
behind a misconfigured proxy) share one such limit.
