---
title: install.sh no longer reuses a broken or half-finished download, and a server that stops sending no longer blocks it for ever.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A download of the release archive, of Bun or of its digest list now ends with a clear message
when the server does not answer or the time limit passes, instead of waiting without end. A
file gets its final name only when it arrived whole, so the next run never starts from a
broken one. The production installer's own Bun download works in the same way.

Each run of `install.sh` now unpacks into directories of its own, so two runs at the same time
do not disturb each other, and removes what an earlier interrupted run left behind.
