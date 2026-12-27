---
title: Destructive maintenance operations wait while an image update is requested or running.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-destructive-door-image-update-outstanding
---
A container (image) update replaces the running container. An operation such as resetting a
hierarchy, moving a TLD or updating the data version could start after the update was
requested and be cut off half-way when the container was swapped. These operations now refuse
while an image update is pending or running: cancel the pending request in the Update panel, or
let the host finish the update, then run them.
