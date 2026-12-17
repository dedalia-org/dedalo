---
title: A thesaurus reset whose database client failed after it committed keeps its pending unpublish work.
type: fixed
audience: admin
date: 2026-12-17
---
Resetting a published thesaurus records, for every published term it removes, that the term must still be withdrawn from the publication. When the reset failed, those records were withdrawn as "rolled back, nothing owed". A reset can fail on the client side after the database has already committed it (a lost connection while the answer is on its way). The removed terms then stayed public, and nothing was left to withdraw them.

The reset now asks the database what became of its transaction whenever its client fails after it began, as it already did for a stopped reset. A committed reset is reported as done and its unpublish work stays owed. One the database rolled back withdraws it as before. When the answer cannot be read, the work stays owed and the report says to check the thesaurus before retrying.
