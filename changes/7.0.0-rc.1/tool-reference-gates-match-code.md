---
title: The tool developer reference states each action's permission gate as the code declares it.
type: fixed
audience: developer
date: 2026-12-16
---
The Time Machine reference still listed the bulk undo (`bulk_revert_process`) as open to anyone with write access on the section; it is restricted to global administrators, and the page now says so. The media versions reference named a gate kind (`'record'`) its actions do not use; they are gated `'record_tipo'` (the section–component pair plus the record's project scope). A new check compares every permission claim in the tool reference pages with the gates the loaded tools declare, so a page can no longer drift from the code.
