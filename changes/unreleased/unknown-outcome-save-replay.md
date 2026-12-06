---
title: A save whose result was lost is never stored twice.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-client-unknown-outcome-replay
---
When the server could not confirm whether a field's save had been applied (the first attempt
was still running, or its answer was lost), the next save sent the same change again as a new
operation, and a new value could be stored twice. The field now asks the server about the
original save instead: the server answers what happened to it, and applies it at most once.
Further edits to the field wait until that is known. When the server can no longer tell (also
when it was restarted in between and lost track of the original save), nothing is re-sent and
the field asks you to reload and check the record.
