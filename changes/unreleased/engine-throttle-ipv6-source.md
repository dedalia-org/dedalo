---
title: The login and password-recovery throttles count an IPv6 client by its /64 network.
type: security
audience: admin
date: 2026-11-28
---
Before, the login throttle (per user name and address, and per address whatever the user
name) and the password-recovery throttle counted each client address exactly as it was
written. One IPv6 site holds at least a /64 network and can change the rest of its address
at every request, so it got a fresh count each time and never reached the per-address
limits; the same address written two ways, or an IPv4 client seen as `::ffff:a.b.c.d`, was
also counted twice. Now an IPv6 client is counted by its /64 network, one address is one
count however it is written, and an IPv4-mapped address counts as its IPv4 address. So
does an IPv4 client reached through a NAT64 translator (`64:ff9b::a.b.c.d`): before, every
such client shared one count, so failures from any of them could lock all of them out. A
client port that a proxy appends to the forwarded address (`a.b.c.d:port`, `[v6]:port`) is
ignored. IPv4 counts are unchanged. Lockouts already running for an IPv6 address start again from zero
once after the update.
