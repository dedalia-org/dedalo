---
title: Stopping a server transcription now ends it.
type: fixed
audience: user
date: 2026-12-23
breaking: false
---
A stopped transcription job kept asking the transcriber for its result for up to half an
hour, and still wrote the transcript when it arrived. While it did, moving media files was
refused. The job now ends within moments of the stop and writes nothing, unless the finished
transcript had already arrived.
