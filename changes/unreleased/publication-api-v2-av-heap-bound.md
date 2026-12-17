---
title: A public audiovisual request no longer makes the publication API hold many times the transcription in memory.
type: fixed
audience: admin
date: 2026-12-17
---
The public API v2 reads the whole transcription of an audiovisual record to place a fragment on its video (`av-fragments`, the MCP `get_av_fragment` tool and `av-indexation-fragment`). On a large transcription with dense markup it kept an object for every mark, tag or entity, and one request could use 15 to 40 times the size of the text: about a gigabyte for a 16 MB transcription, enough for repeated anonymous requests to exhaust a small publication server. It now keeps only the time codes and a count every few thousand characters, so a request uses a few bytes per character of the transcription. The answers are unchanged. See [the API's denial-of-service bounds](./diffusion/publication_api/v2/security.md#denial-of-service-bounds).
