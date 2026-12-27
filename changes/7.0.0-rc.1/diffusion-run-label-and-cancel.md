---
title: Cancelling a publication in the maintenance panel stops that publication only.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-run-label-and-cancel
---
The panel cancelled by a label, so two users' publications could stop together. It now cancels the row you chose. A
request for an element that does not publish the section is refused at once instead of waiting in the queue to fail,
and a pause given while the queue is draining is no longer undone when the drain ends.

The published-languages check also said it was complete when a database had not answered. It now names that database.
