---
title: A failed identifying-image capture no longer leaves image files of the removed record in the media folders.
type: fixed
audience: user
date: 2026-12-17
---
When creating an identifying image from a video failed after the frame was extracted (for
example when the image derivatives could not be built), the new record was removed but its
image files stayed in the live media folders, named after a record that no longer exists.
They are now moved to the `deleted` folder with the record.
