---
title: A late "field in use" answer no longer takes the cursor out of the field you moved to.
type: fixed
audience: user
date: 2026-12-20
breaking: false
---
When you click into a field, Dédalo asks the server whether another user is editing it. That answer arrives a moment later. If you had already moved to another field and the first field turned out to be in use, the late answer took the cursor out of the field you were typing in. It also opened a warning about the field you had left, and could later move the cursor back there. Now an answer only acts while its field is still the one you are in. See [events](./core/events.md#activate_component).
