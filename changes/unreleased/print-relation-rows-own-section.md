---
title: Printing a relation that points at several sections prints the right records.
type: fixed
audience: user
date: 2026-12-23
---
In the Print tool, a table over a relation with more than one target section (places from two countries, for
instance) could show the value of an unrelated record, leave rows out or print only the Id column, without
any warning. Each row is now read from its own section; a column that section does not have stays blank.
Fields dragged from the panel onto the table follow the same rule.
