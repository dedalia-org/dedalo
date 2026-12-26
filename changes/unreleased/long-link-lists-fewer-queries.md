---
title: Saving fields with very many links is faster.
type: fixed
audience: user
date: 2026-12-23
---
Removing one link from a field with 1,000 links ran at least one database query per remaining link, and
adding many children to a term read all its children once per child. Both now read them together.
