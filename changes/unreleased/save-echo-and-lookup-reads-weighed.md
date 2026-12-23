---
title: Every read of a component counts the records it loads against the work limit of a request.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-17-emission-weight
---
Lists already counted them. A read of one component, a search result shown in a field, and the list of related
records did not, so one request could load far more than the limit into the memory of the server. A request over
the limit is refused with the same message as a list.
