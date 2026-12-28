---
title: The Time Machine no longer restores fields that are computed.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-16-tm-section-restore-undelete-scope-media-notice
---
Some fields store nothing of their own: narrower terms, indexations, incoming links, external data, information widgets. Restoring an old value of one wrote links into the record that searches then counted. The Time Machine is no longer offered on these fields, and a request to restore one is refused.
