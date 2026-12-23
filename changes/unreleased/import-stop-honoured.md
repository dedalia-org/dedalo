---
title: Cancelling an import stops it.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-import-stop-honoured
---
*Cancel* in the job tray did not stop a CSV import: every remaining row of the file was still written. The import now stops after the record it is writing, and the report says how many rows were left out. What was imported before stays, and can be reverted as one run. A Zotero import can no longer be reverted while its PDF files are still being saved.
