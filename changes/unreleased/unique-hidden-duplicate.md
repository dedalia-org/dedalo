---
title: A repeated value is also announced when it is in a record you cannot open.
type: changed
audience: user
date: 2026-12-25
wc: WC-2026-12-25-unique-hidden-duplicate
breaking: false
---
A text field that must be unique warns while you type a value that another record already has. Until now a
value used only in a record of a project you do not belong to gave no warning. Now the field says "Already
used in a record you cannot open", without telling which record or project it is. It is still only a
warning: you can save. See [unique](./core/components/component_input_text.md#unique).
