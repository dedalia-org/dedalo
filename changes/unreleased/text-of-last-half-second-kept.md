---
title: The text typed just before leaving a formatted text field is saved.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
What was typed in the last half second in a formatted text, or in a JSON field, was not yet counted as a change: closing a tool or changing page right after typing lost it without a question. It now counts, and is saved when you leave the field. JSON that is not yet valid cannot be saved: you are asked before it is lost, also when an earlier change of the same field was just saved. When a JSON or password field is read again from the server and what you had typed is no longer in it, you are not asked about it any more. If you decide to stay when asked about unsaved changes, the page buttons of the list work again; before, they stayed blocked. The display settings of the 3D viewer (background, lights) no longer count as unsaved text of the record.
