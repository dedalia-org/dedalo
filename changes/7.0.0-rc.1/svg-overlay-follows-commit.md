---
title: Cancelling a Time Machine restore of an image's drawing no longer replaces the drawing shown over the image.
type: fixed
audience: user
date: 2026-12-13
---
In the Time Machine, picking an older version of an image's drawing layers and then
cancelling the confirmation used to leave the old drawing on screen over the image,
while the record itself still held the current layers. The drawing file is now written
only when the change is actually saved: a cancelled or refused change leaves it exactly
as it was. A whole-record restore now also puts back the drawing that belongs to the
restored layers.
