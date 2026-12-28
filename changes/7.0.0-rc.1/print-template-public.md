---
title: A print template can be shared with the other users.
type: added
audience: user
date: 2026-12-24
breaking: false
---
The Print tool has a **Public** control beside the template name. Mark it and press Save, and every user who opens Print on that section finds the template in the list. Only its author, or a global administrator, can change or delete it; anyone else can save a copy. The guide promised this, but no control existed and every template stayed private. Saving a template now also records its owner, so a profile that saves templates needs write permission on the fields `dd625` and `dd654` of the layout templates section (`dd25`), and on `dd640` to share them. The one-time command that shares presets with no owner no longer makes private print templates public. When a filter matches more than 100 records, the most for one run, Print now says exactly that; it said that 101 matched, however many there were. See [Print](./using/tools/using_print.md).
