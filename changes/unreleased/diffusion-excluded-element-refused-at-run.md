---
title: A publication job already queued for an element that is then excluded is no longer run
type: changed
audience: admin
date: 2026-11-27
breaking: false
wc: WC-2026-11-22-diffusion-excluded-elements
---
A publication job that was already waiting in the queue when its diffusion element was added to
`tool_diffusion`'s `EXCLUDE_DIFFUSION_ELEMENTS` used to run anyway. Now it is checked when it
starts (and again if it has to restart after a lost runner): it is marked failed with "Not run:
publication to this element is disabled", and nothing is published or unpublished. A run already
in progress when the element is listed is not stopped part-way.
