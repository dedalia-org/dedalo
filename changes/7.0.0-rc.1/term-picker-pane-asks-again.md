---
title: The thesaurus pane of a field can be opened again after a failure.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
When the first read failed, for example while the server restarted, the pane showed the same error until the record was reloaded. Closing and opening it now asks the server again, and the message says what is wrong, such as a thesaurus that is not active.
