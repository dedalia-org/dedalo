---
title: The audit trail of a publication host survives a full disk and has no size limit.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-06-pubhost-audit-rotation
---
When the disk filled, the agent could write half a line and still carry out the command as audited, and the hourly sealing could keep a cut segment and delete the whole copy. Now a line that does not fit refuses the command, and a sealed segment is read back from the disk before anything is removed. Sealing and checking work in small pieces, so a very long trail neither stops the rotation nor exceeds the memory the service may use. The command that checks the chain by hand is corrected in [Running a publication host](./install/publication_host_operations.md).
