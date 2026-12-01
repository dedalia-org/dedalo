---
title: The publication-host init stop before the first question says each thing once
type: fixed
audience: admin
date: 2026-12-01
---
When `provision init` stopped before its first question (for example, polkit or MariaDB not
installed), the screen listed what you have to do twice and gave the re-run command twice. The
items and their commands now appear once, under "needs your action" in the report. The stop names
them and ends with one `then re-run:` line.
