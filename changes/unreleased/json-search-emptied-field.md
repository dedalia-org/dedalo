---
title: Searching a JSON field for *not empty* no longer finds emptied fields.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-055
---
After the content of a JSON field was removed, the record was found both by *empty* (`!*`) and by *not empty* (`*`), and also by *different from* (`!=`). It is now found by *empty* only.
