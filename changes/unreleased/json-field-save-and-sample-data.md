---
title: A JSON field keeps `false`, `0` and empty text, and saves only what changed.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
Pressing **Save** without editing wrote a new entry in the record's history, and emptied a stored `false`, `0` or `""`. Nothing is sent now when nothing changed, and those values are shown. **Add sample data** asks before it replaces a document, and the download holds the value alone.
