---
title: The Publication API v2 says when it leaves inbound relations out.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-resolution-limits-honest
---
A record that more than 50 others point to resolves the first 50, and the answer now carries a notice with how many were left out. Relations the request did not ask for no longer count towards the 50, a record is returned once, and a full page no longer ends in a `429`. A `table.column` target works again on a long text column.
