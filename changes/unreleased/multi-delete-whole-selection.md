---
title: Deleting all records found now deletes all of them, not only the first 1000.
type: fixed
audience: user
date: 2026-12-23
---
When an administrator deleted a list with more than 1000 records, only the first 1000 were deleted and
the operation ended as correct. Now every record found is deleted. A selection that could only be deleted
in part is refused before anything is removed.
