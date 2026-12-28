---
title: Duplicating a record no longer copies the files of a media field the user may not edit.
type: fixed
audience: user
date: 2026-12-16
breaking: false
---
When a user who may view but not edit an image, audiovisual or PDF field duplicated a record, the copy correctly left that field empty, but its files were still copied to the new record's name on disk. Those files were listed nowhere and never cleaned up, and a later upload to that field of the copy could pick them up. The files of a field that is not copied now stay behind as well.
