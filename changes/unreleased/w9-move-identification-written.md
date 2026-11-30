---
title: The move_locator transform now writes the "Moved from …" stamp its definitions declare.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-move-identification-written
---
Definitions such as *People → People under Study* ask the move to mark every moved record with a shared "Moved from People" reference. The report said this was done, but nothing was written, and the move cannot be undone. The transform now creates that reference record once (or finds it on a re-run) and adds it to every moved record, with Time Machine history; the dry run shows what it will create. A definition whose hook is malformed is refused instead of running without it. See [Updates](./administration/updates/index.md).
