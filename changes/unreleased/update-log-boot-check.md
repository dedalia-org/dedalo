---
title: A moved update log or export folder outside the server's writable folders is refused at start.
type: fixed
audience: admin
date: 2026-12-11
---
On a production install, the server checks at start that every path it writes lies in a folder its systemd unit may write, and refuses to start otherwise. Two paths were not checked: `UPDATE_LOG_FILE` and an absolute `DEDALO_TOOL_EXPORT_FOLDER_PATH`. A moved update log passed the start, then every line of an update's progress log was silently lost, the log you read to resume a failed update. Both are now checked, and every configuration key that names a path is now either checked or documented as one the server never writes.
