---
title: An empty list of sections the assistant may write to now allows none in change plans too.
type: security
audience: admin
date: 2026-11-30
---
When the sections the assistant may write to were configured as an empty list, a single write
was refused, as intended, but a change plan of several writes treated the empty list as "no
limit" and could be confirmed for any section. Both now ask the same rule: an empty list allows
no section; leaving the setting unset is what means no limit.
