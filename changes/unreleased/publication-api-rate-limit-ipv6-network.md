---
title: Publication API v2: an IPv6 network can no longer bypass the rate limit, and the limiter's memory is bounded.
type: security
audience: admin
date: 2026-11-28
---
The public Publication API (v2) limits each client to `RATE_LIMIT_RPM` requests per minute.
It counted each IPv6 *address* as a separate client. An IPv6 site is given at least a `/64`,
so anyone could use a new address for every request and was never limited. Each new address
also added an entry in memory.

Now an IPv6 client is its `/64` network (`RATE_LIMIT_IPV6_PREFIX`, default `64`). Different
spellings of one address count as one client, and an IPv4 client reported as
`::ffff:a.b.c.d` counts as that IPv4 address. At most `RATE_LIMIT_MAX_BUCKETS` clients
(default `100000`) are metered at once. Beyond that, a new client takes the place of one that
has sent nothing for a full minute, or, when there is none, shares one quota with the other
new clients. A client that sends at least one request per minute keeps its own quota.

Nothing to change for most installs. If several real users share one `/64` (some campus or
carrier networks), raise `RATE_LIMIT_RPM` or `RATE_LIMIT_IPV6_PREFIX`.
