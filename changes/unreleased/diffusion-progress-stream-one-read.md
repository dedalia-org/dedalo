---
title: An open publication progress window no longer piles up database reads when the database is slow.
type: fixed
audience: admin
date: 2026-12-17
---
The publication progress bar and the maintenance panel's live publication queue read their state from the database several times a second. When the database answered more slowly than that, each open window started a new read before the previous one had finished, so a slow database received ever more reads from the same windows, which slowed it further for everyone. Each window now waits for its read to finish before starting the next one. Two new counters on the server's counters page, `diffusion_job_streams_opened` and `diffusion_job_streams_closed`, show how many progress windows are open.
