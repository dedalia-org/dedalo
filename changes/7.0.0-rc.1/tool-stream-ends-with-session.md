---
title: A tool’s live progress stops when the session ends.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-tool-stream-session-bound
---
A stream a tool answers with, such as the site builder's conversation or a large export, went on after
the user logged out, was closed out or lost access. It now stops within 15 seconds: an event stream with
an `error` event that says why, any other stream cut before its end.
