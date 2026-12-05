---
title: No pattern match in the server can be made to run for minutes by crafted text.
type: security
audience: admin
date: 2026-12-05
---
Many small text checks in the server — reading search values, file names, rich text, imported
records, harvested pages, installer and update output — used pattern matches whose cost could
grow with the square (or worse) of a crafted input. Every one of them has been rewritten to run
in time proportional to its input, with identical results, and a test now checks every pattern
in the server code and fails when a new one could backtrack this way.
