---
title: One unreadable media file no longer stops the copy of all the others to a publication server.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-media-copy-put-failed
---
The copy stopped at the first file it could not read or send, on every attempt, so the files after it never arrived. The
file is now named in the server log, the rest are copied (when many files are refused, over the next rounds), and the panel shows
the copy as failed (`put_failed`) until that file is corrected.
