---
title: Server log lines have one shape, and a client can no longer forge or split one.
type: changed
audience: admin
date: 2026-12-20
---
Every line the server writes now goes through one logger, in one shape:
`[subsystem] event key=value … [req <id>]`. Text a client controls (an unknown action
name, a request's description, a URL) is escaped and capped, so it can no longer add a
fake line to the log or hide in an ANSI escape. A URL is logged as its origin only.

What changes for you:

- **New setting `DEDALO_LOG_FORMAT`** (`text`, the default, or `json`). With `json`, each
  line is one JSON object `{ts, severity, subsystem, event, request_id, …}`, ready for a
  log collector. An error rides inside the object as
  `error: {name, code, stack, causes}`, its stack capped at 8192 characters; one record
  stays under 32 KiB (it is marked `truncated` when it had to shrink).
- **The access log** (`DEDALO_ACCESS_LOG=true`) is always JSON and gains `severity`,
  `subsystem` (`api`) and `event` (`access`). The keys it had before keep their names.
- **Slow requests** are logged as `[slow-request] request.slow api=… ms=… threshold_ms=…`.
- Subsystem names with spaces are written with `_` (`[diffusion runner]` becomes
  `[diffusion_runner]`). If you search or alert on log text, check your patterns.
- The counters endpoint gains `log_events_total`, `log_<severity>_total` and
  `log_event_<event>` (`log_event_unlabelled` for an event that is not a fixed name).
