---
title: Lists with choice fields stay fast while other people are saving, and their labels follow edits to the terms they show.
type: fixed
audience: user
date: 2026-12-17
breaking: false
---
The options of a select, radio or check box field are built once and kept in memory. Any save anywhere in the system while they were being built used to stop them from being kept, so a list opened while an import or a colleague was saving rebuilt the options again for every row. Now only a save to the records the options come from does that, and one list read builds each option set once. When the option labels are taken from another linked field (for example a term of a thesaurus), the kept options are now dropped after any save, so an edited term no longer keeps showing its old name in those labels.
