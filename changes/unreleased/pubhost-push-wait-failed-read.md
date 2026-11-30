---
title: The publication-hosts panel keeps waiting for a push through a failed status read.
type: fixed
audience: admin
date: 2026-11-30
---
After **First use** or **Push APIs** answered that a push was running, the panel checked every
few seconds whether it had ended. One failed check (a network blip, a busy server) stopped the
wait after five seconds with *this panel stopped waiting*, and the next step ran before the push
ended. A failed check is now skipped and the panel keeps waiting.
