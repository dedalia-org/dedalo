---
title: Media failure messages shown to curators no longer reveal server file paths.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-failure-lines-wire-safe
---
When an upload, a cache rebuild or an audio/video version build partly failed, the messages returned to the user quoted the underlying error, which named absolute paths on the server. They now give the failing tier or record and a plain reason; the full error is written to the server log. Finished audio/video version jobs report their new files relative to the media folder.
