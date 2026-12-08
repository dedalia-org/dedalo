---
title: Records fetched from external services are remembered within a memory limit, configurable with DEDALO_EXTERNAL_ROW_CACHE_BYTES.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-external-row-memory-bound
---
Dédalo remembers the records it fetches from external services such as Zenon, so a page does not
ask for them again. That memory had no limit: looking up many different identifiers could fill
the server's memory until it stopped. It is now limited (64 MiB by default, set with
DEDALO_EXTERNAL_ROW_CACHE_BYTES); the records used least recently are forgotten first, and a
record is fetched again once it is older than a day. During an outage, the last known values are
still shown for at least that day.
