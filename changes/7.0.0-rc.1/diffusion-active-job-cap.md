---
title: A limit on how many publications may be waiting or running, per user and in total.
type: added
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-diffusion-active-job-cap
---
One user could queue any number of publications and make everybody else wait. Now each user may have 10 publications waiting or running at the same time, and all users together 100. A publication over a limit is refused with a message that names the limit, and nothing is queued: start it again when one has finished.

Change the limits with `DEDALO_DIFFUSION_ACTIVE_JOBS_PER_USER` and `DEDALO_DIFFUSION_ACTIVE_JOBS_TOTAL`. Requeuing a finished job from the maintenance panel counts too, for the user who started it. Deleting records, retrying pending withdrawals and recovering an interrupted publication are never limited.
