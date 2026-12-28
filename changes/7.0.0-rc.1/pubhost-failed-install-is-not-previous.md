---
title: A release whose install failed is never the one *Roll back API* returns to.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When an install on a publication host failed or was cut off just before the switch, for example with a full disk, the new release stayed on the host as the previous one, though it had never served. It is now removed, and the rollback goes to the last release that served.
