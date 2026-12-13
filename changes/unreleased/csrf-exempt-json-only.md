---
title: Another website can no longer sign your browser in to someone else's account.
type: security
audience: admin
date: 2026-12-13
breaking: true
wc: WC-2026-12-13-csrf-exempt-json-only
---
A page on another site could post a hidden form to Dédalo's login and leave your browser signed in to an account the attacker controls. Anything you then catalogued would go into that account. The login, password recovery, start-up and update-server requests that work without a session token are now accepted only as JSON, which another site cannot send.

Scripts that call these requests directly must send the header `Content-Type: application/json`. Dédalo's own pages and servers already do.
