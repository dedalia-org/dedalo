---
title: A form that is not yet saved (a staging form or a new-record form) no longer accepts a link to a record the field cannot point to.
type: fixed
audience: user
date: 2026-12-16
breaking: false
---
A relation field in a form that is kept on the server until it is applied (the Values form of an import tool, a new record not yet created) accepted any linked record the browser sent, even one from a section the field does not point to. It now follows the same rules as saving the field on a record: a link outside the field's target sections is refused with the usual message, and nothing is kept.
