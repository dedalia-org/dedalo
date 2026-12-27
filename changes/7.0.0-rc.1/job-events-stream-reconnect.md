---
title: The progress stream of a long job now lives at most 15 minutes and says when to reconnect.
type: changed
audience: developer
date: 2026-12-22
wc: WC-2026-12-22-job-events-reconnect-frame
---
`dd_utils_api::get_job_events` no longer holds one connection for the whole run. When a job outlasts the stream, the last frame is still running and carries `reconnect: true`: call the action again with the same `job_id`. A stream whose session has ended, or that meets maintenance mode, ends on a frame with a typed `error` and no job data. The Dédalo client reconnects by itself, so a long CSV import or video transcode keeps showing its progress and ends with its report. If the connection to a CSV import is lost, the import button stays locked and the panel says the import may still be running.
