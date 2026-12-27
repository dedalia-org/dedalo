---
title: Data exports are recorded in Activity.
type: added
audience: admin
date: 2026-12-10
---
Exporting data with the export tool left no trace in Activity. Now every time
export data leaves the server — an export grid answered, or a built export file
downloaded — Activity gets one **Download** row naming the user, the exported
section and the format (for a file also the job, file name and record count).
Building, previewing, listing or deleting an export writes nothing. See
[Logger](./core/system/logger.md).
