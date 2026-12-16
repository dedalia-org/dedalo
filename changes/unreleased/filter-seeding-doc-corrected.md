---
title: The project field page now describes correctly which project a new or emptied record gets.
type: changed
audience: admin
date: 2026-12-16
breaking: false
---
The project field (component_filter) page said that a record created by an import, the API or a tool starts with no project, and that emptying a record moves it to the default project. Neither was true. Every new record is created inside a project: the creator's first authorized project, or the default project for a global administrator. Emptying a record gives it the first authorized project of the user who empties it. The page now says so.
