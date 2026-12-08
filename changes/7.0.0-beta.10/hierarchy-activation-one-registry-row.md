---
title: Installing the same empty thesaurus twice at the same time no longer creates two Hierarchies records for it.
type: fixed
audience: admin
date: 2026-11-30
---
When two people (or one double-clicked request) installed a thesaurus that ships without terms from Maintenance › Add hierarchy at the same moment, each could create its own Hierarchies record for the same TLD, so the thesaurus showed twice in the thesaurus area. The record is now created under a per-TLD lock and looked up again first: the second install finds the record the first one made and only completes its activation.
