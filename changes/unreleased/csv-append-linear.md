---
title: Appending a large CSV column of links or values onto records that already hold many no longer slows the import to a crawl.
type: fixed
audience: user
date: 2026-12-17
breaking: false
---
An import in append mode checked every new link or value against everything the field already held by copying and rescanning the whole list once per new entry, so the time grew with the square of the field's size. Each entry is now checked once against an index of what is already there. The result is the same: the same entries are added, the same duplicates are skipped, and a duplicate still points to the item it repeats.
