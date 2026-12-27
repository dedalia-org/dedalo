---
title: Tag marks typed inside an HTML attribute are no longer turned into images.
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-tag-marks-data-state-only
---
A transcription mark such as an index, note or person mark is drawn as a small image. A mark stored inside an HTML attribute, for example an image's alternative text, was also replaced, and the replacement could break out of that attribute and add attributes to the surrounding element, in list views, in the editor and on published pages. Marks are now drawn only in the visible text; inside attributes, comments and script or style blocks they stay as typed.
