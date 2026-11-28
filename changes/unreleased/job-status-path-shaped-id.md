---
title: A job-status request can no longer read or change files outside the job folder.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-job-status-path-shaped-id
---
The upload tool's job-status request named the job by an id the browser sends, and the server
built the job's status-file name from it unchecked. A crafted id such as `../other/file` reached
outside the job folder: the answer revealed whether that JSON file existed and returned part of
its content, and a file shaped like a running job could be rewritten as interrupted. Every job id
is now checked against the shape the server itself gives job ids before it becomes a file name;
any other id gets the same "job not found" answer as an unknown job, and nothing is read or
written. Real job ids are unaffected.
