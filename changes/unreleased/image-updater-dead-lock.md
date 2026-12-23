---
title: The host updater says when the lock of a killed update stops it.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
An update started as root and killed left a lock that the updater's account may not remove. Every pass then reported an update in progress, for ever, and a request from the panel stayed waiting. The pass now fails with the path to remove, and the request is recorded as refused.
