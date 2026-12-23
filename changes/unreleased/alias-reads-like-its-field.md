---
title: A component alias shows the same data as its field in every view.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-020
---
A component alias shows a field under another place or view. Its value was empty in the related records panel, in the
exports (also in the raw format) and in the indexation grid. The labels attached to its items were not shown, and a
label added through the alias was not found again by the field. All of them now read and write the data of the original
field.
