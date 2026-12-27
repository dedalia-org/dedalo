---
title: The Publication API v2 can keep passages of a transcription out of its answers.
type: added
audience: admin
date: 2026-12-26
wc: WC-2026-12-26-publication-api-v2-restricted-passages
---
Set `RESTRICTED_TERMS` to a list of thesaurus terms (for example `ts1_23,ts1_45`) and every passage of a transcription indexed with one of them is blanked in every answer: records, searches, fragments, batches and the MCP tools. A record that holds one is no longer found, counted or sorted by its text, so a hidden word cannot be guessed by searching for it. While the setting is on, answers do not carry the `X-Response-Time` header, and the first question about the text of a large table may answer `503` with `Retry-After` while its records are read.

The setting is empty by default. Only the exact terms of the list count: write their narrower terms too if they must be hidden. If your API v1 sets `TERM_ID_RESTRICTED` or `AR_RESTRICTED_TERMS`, write those terms here too: v2 does not read the v1 configuration. It does not cover the media files or the subtitles; the Security page of the Publication API v2 lists what stays out.
