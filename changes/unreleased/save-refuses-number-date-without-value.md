---
title: The API refuses a number or a date that carries its value under the wrong name.
type: fixed
audience: developer
date: 2026-12-24
breaking: false
---
A save of `[{"number": 5}]` in a number field, or of `[{"value": "1990"}]` in a date field, answered correctly and stored an item with no value. It is now refused with `request.invalid_data` and nothing is written. A number holds its value in `value`; a date, in `start`, `end`, `period` or `hour`.
