---
title: A tool folder that is a link to a place outside the tools folder is refused.
type: security
audience: admin
date: 2026-12-26
breaking: false
---
The server code of such a tool was already refused, but its browser files were still served and it could be registered. Now the tool is not loaded, not registered and not served, and the server log names it. Copy the tool into the tools folder, or declare the folder that holds it in `DEDALO_ADDITIONAL_TOOLS`.
