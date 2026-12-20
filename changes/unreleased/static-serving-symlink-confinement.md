---
title: The engine no longer serves a file that a symbolic link inside the application, a library or the development media folder points to outside it.
type: security
audience: admin
date: 2026-12-20
breaking: false
---
The engine checked that a requested path stayed inside its folder, but for a folder address it checked the folder before adding `index.html`, it checked only the top folder of a third-party library, and the development media route did not follow links at all. A symbolic link placed inside one of these trees could therefore make the engine serve a file from anywhere on the server. Every one of these routes now checks the exact file it is about to send, after following every link, and answers "not found" when that file is outside the tree. A media type folder (for example `image`) that is itself a link to external storage keeps working on the development media route; a link deeper inside it, such as a quality folder pointing at another disk or a file link that changes the file's type, is not followed there and answers "not found". Production media is served by the web server, which this change does not affect. No shipped tree contains such a link; this closes the door before one is added by hand or by an unpacked archive.
