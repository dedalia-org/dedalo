---
title: Under maintenance, refused logins from one address are limited again.
type: security
audience: admin
date: 2026-12-13
breaking: false
---
While the system was in maintenance mode, a refused login gave back its place in the per-address login limit, yet each refusal still cost a full password check. One address could therefore send unlimited logins and hold up the administrator's own login, the one that ends maintenance. A refused attempt now still counts against its address. It does not count against the account, so earlier failures stay as they were.
