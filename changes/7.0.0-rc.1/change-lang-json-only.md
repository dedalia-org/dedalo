---
title: Another website can no longer change the language of the login page.
type: security
audience: admin
date: 2026-12-17
breaking: false
---
The login page's language selector stores the chosen language before anyone logs in, and the
next login uses it. Another website could submit a hidden form to that request and choose the
language for a visitor. The request is now refused unless it comes from Dédalo's own pages,
as was already the case for the login itself.

Wire contract: `WC-2026-12-13-csrf-exempt-json-only`.
