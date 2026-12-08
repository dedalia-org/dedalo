---
title: "Publication host guided install: one edit per virtual-host file, and a pairing from an earlier run is no longer claimed as verified."
type: fixed
audience: admin
date: 2026-12-04
breaking: false
---
When a virtual-host file held both hand-written lines of a manual install and still needed the
instance's include, init offered two edits of the same file, and the second always stopped with
"changed since shown". It is now one edit: the lines are removed and the include added in one
backup, one configuration test and one reload.

A re-run used to report the host as paired whenever an earlier run had paired it, even after the
work system removed the host. It now says the pairing is recorded, not verified, and names
`--decide pair.engine=replace` to pair again.
