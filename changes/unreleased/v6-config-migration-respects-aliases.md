---
title: Migrating a v6 configuration no longer adds a key the `.env` already sets under another name.
type: fixed
audience: admin
date: 2026-12-17
---
The v6 configuration migration appends to `../private/.env` only the keys it does not already define. A key the file set under an accepted alias, or under a retired name, counted as missing, so the migration appended a second setting next to it and the two could disagree. The migration now recognises every spelling of a key, leaves the existing line alone, and reports which spelling it found.
