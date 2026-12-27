---
title: A published list keeps each empty position in its place when its values come through two linked records.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-nested-empty-value-order
---
A publication field can declare `empty_value` so that a linked record without a value still
occupies its position in the published list. When the values were reached through two or more
links (a catalogue entry, its type, the type's coins) and the field grouped them by record, the
empty positions were moved to the end: `[24.5, 8, null]` instead of `[24.5, null, 8]`. They now
stay in place when the field publishes a value (a number, a text) of the last linked record.
Fields that declare `empty_value` this way must be published again.
