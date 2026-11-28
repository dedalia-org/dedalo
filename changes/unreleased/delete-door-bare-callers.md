---
title: The numismatic acquisition tool now logs the image records it removes after a failed coin import.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-delete-door-bare-callers
---
When importing a lot's coin images failed on the second face, the acquisition tool deleted the
image record it had just created for the first face, but wrote no Activity entry for it: Activity
showed the record being created and never said it was gone. The cleanup now goes through the same
delete as the web client, and each removed image record has its Activity deletion entry.
