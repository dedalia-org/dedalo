---
title: Requeuing a failed publication while another run of the same target is waiting or running now says the target is busy, instead of a server error.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-requeue-target-busy
---
In the *Diffusion engine & queue* maintenance panel, requeuing a failed or cancelled run while a
newer run of the same element and section was already queued or running answered with a generic
server error. It now answers that the publication target is busy — the same message a new
publication gets for that conflict — and the failed run is left as it was; requeue it again once
the other run has finished.
