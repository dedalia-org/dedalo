---
title: A non-numeric or out-of-range number setting falls back to its default and says so
type: fixed
audience: admin
date: 2026-11-30
---
A number setting in `../private/.env` (for example `SESSION_TTL_SECONDS` or `LOGIN_MAX_ATTEMPTS`)
that was not a number could be read as "not a number" by part of the server, disabling the limit it
sets. Every reader now uses the setting's default for a non-numeric value and logs the setting's name
once (never its value), and the session and login limits are held to a sensible minimum.
