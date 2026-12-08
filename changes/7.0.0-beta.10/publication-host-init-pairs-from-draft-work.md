---
title: On one machine, provision init pairs with the work system even when no dedalo-ts service runs it.
type: fixed
audience: admin
date: 2026-11-28
---
Until now, `provision init` learned about the work system only from a running `dedalo-ts` (or
`dedalo-ts@<site>`) systemd service. When the work system was started some other way (by hand,
from a development checkout, or by another supervisor), init printed the pairing command with
`<work checkout>`, `<engine user>` and `<the work system's pinned bun>` left for you to fill in,
although the panel that wrote the draft knew all three.

The block under **Install on this server** (Maintenance › Publication hosts) now writes a `work`
block into the draft: this work system's checkout, the account it runs as, its pinned Bun and
its private directory. When no `dedalo-ts` service runs, init pairs with the work system named
there, after the same checks as for a service: the account is not root, owns the private
directory, and is in `engine_group`. When a check fails, init names it and prints the pairing
command with every value filled in, including a relocated private directory. A running service
always wins over the block; a stopped or failed one yields to it. A draft for two machines (TLS)
is refused if it has one. If one of the values is outside what init accepts (a checkout path
with a space or a non-ASCII letter, an account name with a dot), the panel leaves the block out
and says why, instead of writing a draft init would refuse.

Copy the block from the panel again to get the new draft.
