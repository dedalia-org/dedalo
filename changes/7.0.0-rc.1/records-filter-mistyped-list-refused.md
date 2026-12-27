---
title: In the *Records filter*, a mistyped list of numbers no longer opens the whole section.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-08-12-filter-records-enforced
---
In a user's record, a text such as `#12, #15` or `oh12` in the *Records filter* was saved as an empty list, which means *no restriction*: the user could then see every record of that section, and nothing said so. Such a text is now refused: the row is marked in red and the saved list stays. An import or an API call that sends a list with no valid number is refused too: a restriction is lifted only by emptying the field. Deleting a refused text, or one whose save failed, before anything was saved leaves the row empty, with no error message; if the connection was lost and it is not known whether the list was saved, the row shows it again, marked as not saved. **Check the users whose rows you find empty and did not empty yourself.**
