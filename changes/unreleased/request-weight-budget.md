---
title: One oversized API request can no longer freeze or exhaust the server before it is refused.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-request-weight-budget
---
Every API request was limited in size (8 MB for a logged-in user), but not in shape: a request of a few megabytes holding millions of tiny items made the server spend seconds and gigabytes of memory checking it, freezing every other user, before it was refused. Each request is now measured before anything else is done with it — how many values it holds, how deeply they nest, how long its longest list is and how much text it carries — and one past a limit is refused at once with a "request exceeds its budget" message. Each request also has a work budget: what it asks the server to do is counted before it is done, and a request that asks for too much is refused instead of running for minutes. The limits are configuration keys (`SERVER_REQUEST_MAX_NODES`, `SERVER_REQUEST_MAX_DEPTH`, `SERVER_REQUEST_MAX_ARRAY`, `SERVER_REQUEST_MAX_STRING_BYTES`, `SERVER_REQUEST_WORK_UNITS`) far above anything the application sends; an installation with a legitimate need raises the key the message names.
