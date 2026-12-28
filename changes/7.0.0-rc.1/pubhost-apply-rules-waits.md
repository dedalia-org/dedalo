---
title: Applying media rules to a publication host no longer reports a failure while the host is still working.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-host-apply-rules-running
---
On a busy publication host, applying the media rules can take several minutes. Dédalo and the
host's agent both stopped waiting after 60 seconds and reported a failure, although the rules were
often applied a moment later. Each now waits longer than the step it depends on. When an apply takes
long, the Publication hosts panel says it is still running and shows the result when it ends; a
second apply on the same host is refused until then. Run `provision apply` on each publication host
after updating its agent.
