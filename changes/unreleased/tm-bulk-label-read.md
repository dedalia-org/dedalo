---
title: Time Machine shows the bulk-process name again and no longer releases your edit locks.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-tm-bulk-label-read
---
Selecting a Time Machine row that belongs to a bulk process (an import or a propagation) showed
"[object Object]" instead of the process name, and released every field you were editing in other
tabs, so another user could take them over. The name is shown as plain text again, and selecting a
row leaves your edit locks alone. Edit locks are still released when you go to a list.
