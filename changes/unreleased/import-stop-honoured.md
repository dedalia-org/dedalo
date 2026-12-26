---
title: Cancelling an import stops it.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-import-stop-honoured
---
*Cancel* in the job tray did not stop a CSV import: every remaining row of the file was still written. The import now stops after the record it is writing, or while it is still checking the file, and the report says how many rows were left out. What was imported before stays, and can be reverted as one run. A Zotero import can no longer be reverted while its PDF files are still being saved, and says that it was stopped when you cancel it at that point. *Import files* also says when it was stopped, and keeps the files it did not reach in the list.

When the progress of an import, a propagation or a cache update cannot be shown, the panel now says so and gives the form back; it stayed blocked, with no message.
