---
title: A save the browser refuses or skips is no longer reported as done, and a refused frame or preset leaves no half-made record behind.
type: fixed
audience: user
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-client-request-door-outcomes, WC-2026-12-20-dataframe-new-frame-one-save
---
Several places in the browser treated a save that was never sent (already saving, a malformed change, nothing to save) as a success. Adding a frame (dataframe) whose link was refused opened the editor on a frame record linked to nothing, and left that record behind. Saving a print layout, an export preset or a search preset could report success with some of its fields missing. The autocomplete could remember an empty result that no server had given.

Now every save answers clearly whether it was stored, refused or skipped. A new frame is created and linked in one step on the server, so a refused link creates no record, opens no editor and says why it was refused. A refused preset field deletes the new preset. A failed delete is reported. The browser also no longer accepts an error page (a non-2xx answer) as a successful reply because of what its body says.
