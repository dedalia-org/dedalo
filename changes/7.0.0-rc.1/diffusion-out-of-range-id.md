---
title: A publication run no longer fails on a record id too large to exist.
type: fixed
audience: admin
date: 2026-12-17
---
A record id larger than any record can have (above 2,147,483,647), reaching a publication through an imported list or a reference to a remote record, made the database refuse the whole read, so the publication batch around it failed, together with the check that a record still exists and the check of its publication flag. Such an id now simply names no record: the records beside it are published, and the id itself is treated as a record that does not exist.
