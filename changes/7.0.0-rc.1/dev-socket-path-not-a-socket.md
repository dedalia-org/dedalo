---
title: The developer installation refuses a socket path that is taken by an ordinary file.
type: fixed
audience: developer
date: 2026-12-22
breaking: false
---
The server never deletes a file that is not a socket, so it does not start when one stands at `SERVER_UNIX_SOCKET`. The installer did not check for this on Linux, and on macOS both the installer and the server said that another server was running there. The installer now refuses such a path before it writes anything and says what is wrong. A socket left behind by a server that was killed is still replaced.
