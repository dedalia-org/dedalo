---
title: The semantic index no longer drops a record it could not read.
type: fixed
audience: admin
date: 2026-12-18
---
When the database or the media disk failed for a moment during indexing, the record was taken as empty and its entries were deleted from the semantic index. They are now kept, and the record is indexed again later.
