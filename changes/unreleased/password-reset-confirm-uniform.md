---
title: The password recovery screen no longer tells an anonymous visitor whether an account exists.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
Asking for a recovery code always answered the same, but the second step did not: after five wrong codes a request made for a real account said "too many attempts", and one made for an unknown name kept saying the code was invalid. Both now answer the same messages after the same number of tries, and cost the server the same check.
