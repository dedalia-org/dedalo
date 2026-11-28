---
title: Deleting several hierarchy or ontology registry records at once now uninstalls all their TLDs, or none.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-registry-delete-multi-target-atomic
---
Deleting a record of the hierarchy or ontology registry uninstalls the TLD it
declares. When several such records were deleted in one request, each TLD was
removed in its own transaction, so an error on the second record left the first
TLD already uninstalled while the request reported a failure. Now the whole
selection is one database transaction: every record is checked and locked before
anything is removed, and an error on any of them undoes all of them. A record
listed twice in the same request is deleted once.
