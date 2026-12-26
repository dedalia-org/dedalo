---
title: Reordering linked records can no longer change them.
type: fixed
audience: user
date: 2026-12-23
---
A reorder request that carried altered data wrote it into the link, and a wrong internal number could
leave the field unable to accept new links. A reorder now only changes the position.
