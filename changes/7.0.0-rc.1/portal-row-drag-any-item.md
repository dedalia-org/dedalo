---
title: A linked record can be dragged to another field whatever that field already holds.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
Dragging a row from one portal to another was refused when the target held an item with the same internal number, which is the usual case for two fields with one link each. The page then sent the refused link again before every later change of the target field, and nothing in it could be saved until the page was reloaded. The dragged link now gets its own number in the target field.
