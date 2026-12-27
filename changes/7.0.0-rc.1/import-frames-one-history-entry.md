---
title: CSV and MARC21/Zotero imports write a field's frames and labels once per record, so their history no longer balloons
type: fixed
audience: admin
date: 2026-12-14
---
When a CSV row, or a MARC21 or Zotero record, carried many items with a frame or a link label
(for example many labelled links in one cell), the import saved the frames one item at a time,
and each save stored the whole field with every frame in Time Machine again: the history grew
with the square of the number of items. Each item is still checked exactly as before (a
different label on an item that already has one still refuses the row), but the frames of one
field are now saved once. Time Machine shows one entry for them, its size grows in proportion to
the number of items, and reverting the import works as before.
