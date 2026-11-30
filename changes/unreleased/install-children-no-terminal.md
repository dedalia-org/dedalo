---
title: The installer's commands no longer share the operator's terminal.
type: security
audience: admin
date: 2026-11-30
breaking: false
---
The installer runs as root on the operator's terminal and asks for secrets there. Some of the commands it starts run code the instance's service account can change (the engine's status probe, the boot probe, `bun install`). They used to stay attached to that terminal, so a compromised service account could read the secret prompts, draw over the installer's screen, or push keystrokes into root's shell. Every command now starts in its own session with no terminal, and anything it leaves running is stopped when the step ends.
