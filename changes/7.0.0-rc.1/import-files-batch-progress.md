---
title: Importing a large batch of media files keeps the server responsive and no longer shows server paths in the error list.
type: security
audience: admin
date: 2026-12-16
wc: WC-2026-12-16-import-files-progress-bounded
---
A media-file import of many files that failed quickly re-sent the whole, growing error list with every file and never paused between files, so a batch of thousands of entries could keep the server busy for minutes and a Stop could not get through. A batch now holds at most as many files as one request list may (`SERVER_REQUEST_MAX_ARRAY`), the progress updates are sent a few times per second with the error count and the latest errors, and the server takes a turn for other users between files. Each file's error in the report is now the import's own sentence: a failing file no longer reports the server's internal file paths.
