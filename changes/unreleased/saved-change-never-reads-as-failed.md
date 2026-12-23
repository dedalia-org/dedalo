---
title: A saved link is no longer reported as an error.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-save-echo-after-commit
---
When the server saved a change to a portal or another relation field but could not prepare the answer, the application showed an error, and trying again added the link a second time. A request that cannot be answered is now refused before anything is saved. If reading the field back fails after the save, the change is kept, a notice says so and the field loads itself again.
