---
title: The installer refuses a switch that is not `true` or `false` in an answers file.
type: fixed
audience: admin
date: 2026-12-23
---
`"diffusion": "true"` with quotes was read as no, and `"register_tools": "false"` as yes, without a word. The installer now names the key and stops before it writes anything.
