---
title: Generating a hierarchy refuses a typology that does not exist.
type: fixed
audience: admin
date: 2026-12-11
---
A hierarchy's typology becomes a record id of the typology groupers when the hierarchy is
generated. A typology that does not exist in the typology list, or one far beyond the existing
groupers, is now refused with a message, before anything is written, instead of creating a grouper
record at that id and raising its counter for good.
