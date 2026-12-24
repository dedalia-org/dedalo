---
title: The web version of a recording carries every microphone.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-av-tracks-not-mixed-notice
---
A recording with one audio track per microphone was converted with the first track alone, so the other speaker was not heard, nor transcribed. The tracks are now mixed. Tracks that declare another language than the first one that declares any are not mixed, and the upload shows a note with how many were left out. A track in a format the server cannot read (the spatial audio of some phones) no longer makes the conversion fail: the other tracks are used. When it is the only sound of a film, the web versions have picture only, the sound stays in the original file, and the upload says so. **Conform headers** refuses a file it would lose such a track from, and says why. Recordings converted before need their versions built again.
