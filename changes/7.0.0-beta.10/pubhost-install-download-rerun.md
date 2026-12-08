---
title: A failed Bun download on the publication host now says how to run the installer again
type: fixed
audience: admin
date: 2026-12-01
---
When `install.sh` could not download Bun or its `SHASUMS256.txt` (the server answered with an
error, or the download timed out), it ended with status 3 and only the reason. It now also prints
`then re-run:` with the exact command, as a stop at its question or a decline already does.
Such a failure is often temporary, so running that command again is usually enough.
