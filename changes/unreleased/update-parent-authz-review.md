---
title: Moving or adding a thesaurus term now also checks the siblings it renumbers and that the parent can show it.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-update-parent-authz
---
Moving a term renumbers the terms left behind under its old parent. That
renumbering wrote to those terms even when the user could not edit them. Now
the move is refused unless the user may edit every term whose position changes.

A term could also be moved under a record that no tree displays, such as a user
or a project, after which it disappeared from the tree. The new parent must now
be a term whose tree shows the moved term. Adding a new term under a parent
that does not exist is refused too, and no record is created.
