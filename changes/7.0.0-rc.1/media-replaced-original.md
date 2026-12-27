---
title: A new original of a video or audio recording no longer leaves versions, audio or transcriptions of the previous one.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-media-replaced-original
---
Uploading a new original with another format (a `.mov` over an `.mp4`) left the previous file beside it, and
the posterframe, the audio and the automatic transcription could be made from the old recording. The
audio and the high-quality versions of the old recording also stayed as versions of the new one.

The previous original is now moved to the deleted files together with every version made from it, and the
upload message names the versions to build again. While an upload is still being processed, the
transcription tool answers that a build is running instead of using the previous audio.
