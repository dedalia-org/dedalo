---
title: The move_locator transform no longer loads every referencing record into memory at once.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
Rebasing the references to a moved section read every matching row of a table — all of its data columns — in one go, which on a large installation could exhaust the server's memory and abort the move. The walk now reads the rows in pages of 500, in the same transaction, so its memory use stays bounded whatever the size of the section.
