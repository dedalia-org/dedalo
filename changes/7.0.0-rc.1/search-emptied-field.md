---
title: A field whose content was removed is found by *empty* only.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-055, WC-2026-12-24-search-different-asks-for-a-value
---
After the content of a text, link (IRI) or JSON field was removed, the record was found by *empty* (`!*`) and also by *different from* (`!=`); a JSON field also by *not empty* (`*`). It is now found by *empty* only: *different from* asks for a value in every kind of field.
