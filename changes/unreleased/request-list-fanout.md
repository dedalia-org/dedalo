---
title: A request that repeats the same section many times no longer multiplies the server's work.
type: security
audience: developer
date: 2026-12-05
wc: WC-2026-12-05-request-list-fanout
---
Asking for the elements of the same section thousands of times in one request built the whole
section thousands of times and could exhaust the server's memory. Each section is now built once,
and a request naming more than 512 different sections is refused with `request.invalid_options`.
The same applies to the list of tag types the transcription print tool asks for.
