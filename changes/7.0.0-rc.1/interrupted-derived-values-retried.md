---
title: A derived value left pending by a stopped server is retried until it is settled.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
If recomputing the values that depend on a record failed while the server recovered the work of a stopped process, the task waited for the next restart. It is now tried again at the next periodic pass.
