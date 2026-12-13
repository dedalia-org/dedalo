---
title: Deleting a record that a coin legend's symbols or a catalogue term's linked type points to no longer fails at random.
type: fixed
audience: user
date: 2026-12-13
---
Two automatic lists copy their content from another record: the symbols a legend's text
tags, and the coins a catalogue term takes from its linked type. When one of these lists
was being recomputed at the very moment someone deleted the record it points to, the
database could stop one of the two as a deadlock: the delete failed with an internal
error, or the recompute was left pending until the next restart. The recompute now takes
its locks in the same order as the delete, so the two simply wait for each other.
