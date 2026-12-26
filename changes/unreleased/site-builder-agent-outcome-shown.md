---
title: "Site builder: an agent's answer and its errors are shown as they are."
type: fixed
audience: user
date: 2026-12-23
breaking: false
---
A Claude Code turn that ended in an error was shown as done, and a turn of the OpenCode agent always ended "done" with no text at all. **Stop** also stops only the conversation it belongs to; it could stop another user's on the same site.
