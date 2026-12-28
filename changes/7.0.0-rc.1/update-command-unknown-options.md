---
title: `bun run update` refuses an option it does not know.
type: fixed
audience: admin
date: 2026-12-23
---
`bun run update abort --help` took `--help` as the note and ended the run. An unknown option, or `--root` without a value, now prints the usage and does nothing.
