---
title: The Time Machine preview shows a linked record's past values only to users allowed to see that record's own history.
type: security
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-09-29-tm-preview-frame-children-as-of
---
When the Time Machine previews a field with dataframes (for example a rating on a linked record),
the linked record's past values come from that record's own history. They are now shown only to a
user who also holds the history permission on the linked record's section; anyone else sees the
linked record's current values in the preview.
