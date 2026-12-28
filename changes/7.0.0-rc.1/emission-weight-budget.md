---
title: A read that would build an oversized response is refused while it is built.
type: changed
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-17-emission-weight
---
- Each field value, option list or page of related records a read puts in its response now counts against the request's work budget (`SERVER_REQUEST_WORK_UNITS`) by its size. The new setting `SERVER_REQUEST_EMIT_BYTES_PER_UNIT` says how many bytes one unit buys. A read that would build a larger response than the budget allows is refused with `request.budget_exceeded` while it is being built, instead of exhausting the server's memory. The default, 128 bytes a unit, caps the data of one response at about 128 MB; a 1000-row list page uses at most about 8% of the budget, an edit record well under 1%. See [configuration](./administration/configuration/config.md).
