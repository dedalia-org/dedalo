---
title: Moving a section between tables during an update no longer fails or loses records.
type: fixed
audience: admin
date: 2026-12-23
---
An update step that moved a section between an ontology table (`_dd`) and a normal one always failed and
was undone. A record created or saved by someone else while a section was being moved could also be deleted
without being copied; the section is now locked during the move.
