---
title: A busy or temporary failure shows its reason.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-08-28-idempotency-key
---
When an action that changes data failed for a temporary reason, for example because another job was running, the browser
repeated the request by itself. The server never runs the same request twice, so it answered that the outcome was
unknown, and that message replaced the real reason. The browser now stops at the first answer and shows its reason. You
can try the action again when you want.
