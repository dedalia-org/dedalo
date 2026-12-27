---
title: The media and private backups no longer lose their good copies after the host's clock ran ahead.
type: fixed
audience: admin
date: 2026-12-18
---
If a host's clock ran ahead for some nights, the backup kept generations stamped in the future. Once the clock was corrected, retention counted them as the newest and removed the genuine ones, the copy it had just made included, and still reported success. Generations stamped later than the run are now left out of the count and named in the backup's log; the copy just made is never removed. If the log names any, check the clock, then move or remove those directories.
