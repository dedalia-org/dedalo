---
title: The progress of a job no longer fills the memory of the server when a browser stops reading it.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-22-job-events-reconnect-frame, WC-2026-12-23-job-streams-per-user
---
Updates waited in memory for a browser that kept the page open without reading them, such as a suspended
laptop. Now it receives the current state when it reads again, and always the result of the job.

One user can keep four live progress connections open at once, over all their windows. The progress of any
further job is still shown, refreshed every three seconds.
