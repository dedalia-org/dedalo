---
title: Reverting a revert no longer puts another file under the field.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
If another file was put in the field and deleted between the two reverts, or the deleted folder was emptied, the field is now listed as skipped. Before, the other file, or none, was put back and reported as exact.
