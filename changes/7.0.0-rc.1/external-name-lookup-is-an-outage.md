---
title: A failed name lookup no longer empties published values from an external service.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-13-external-outage-keeps-previous-row
---
When the server could not resolve the name of an external service such as Zenon, it treated the fault as a blocked address. A publication then wrote the record with that value empty, and editors were told to ask an administrator. It is now an outage like any other: the request is retried, the previously published row is kept and the publication report names the record. An address that is refused stays a configuration error.
