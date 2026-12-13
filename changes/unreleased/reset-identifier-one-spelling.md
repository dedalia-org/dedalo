---
title: Password recovery accepts only the bare address, so one mailbox can no longer be flooded.
type: security
audience: admin
date: 2026-12-13
breaking: false
---
The recovery limit counts requests per account, but it counted each spelling of an address separately. Adding a display name (`n <ana@museum.org>`) or a hidden control character still reached the same account, so anyone could send that account an unlimited number of recovery codes. A request must now give the username or the bare address. Any other spelling is ignored with the usual neutral answer.
