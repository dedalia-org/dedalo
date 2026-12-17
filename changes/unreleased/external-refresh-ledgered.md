---
title: After "update external data" rewrites a list, the lists that depend on it are now updated reliably, and retried after a failure or a restart.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
The "update external data" button of a related-records list recomputes that list from the current data. When the list changed and other lists are built from it in turn, their update used to run with no record kept: a failure, or a server restart at that moment, left them out of date, and pressing the button again did not fix them because the first list was already current. Their update is now recorded as a pending task together with the change: it is removed once done, kept with its error when it fails, and carried out at the next start of the server when the server stopped first.
