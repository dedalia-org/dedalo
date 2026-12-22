---
title: The graph list view groups records by the value of the grouping field again, and shows the group name as text.
type: fixed
audience: user
date: 2026-12-20
breaking: false
---
The graph list view grouped records by a field the server does not send, so every record fell into one group named "undefined", and that name went into the page as markup. Records are now grouped by the text of the grouping field, each group shows only its own records, a record that is not in the list is left out, and the group name is always shown as text.
