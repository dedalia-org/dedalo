---
title: The server refuses to start when `DEDALO_DATA_NOLAN` is not `lg-nolan`.
type: fixed
audience: admin
date: 2026-12-24
breaking: true
---
The code of data without language is fixed: the stored data carries `lg-nolan` whatever this key said. Another value reached only the browser and the semantic index, which then disagreed with the stored data. Any other value now stops the server at start, naming the key; an unset or empty key means `lg-nolan`.

**Action needed** if you set another value: remove the line before you update, or the server does not start.
