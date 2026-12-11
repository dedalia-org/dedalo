---
title: A configuration line whose value is empty but followed by a comment (`KEY= # note`) is now refused instead of setting the key to the comment.
type: fixed
audience: admin
date: 2026-12-11
breaking: true
---
`private/.env` already refused a comment written after a value (`KEY=value # note`), because the reader cannot tell the value from the note. A line with an EMPTY value and a note (`KEY= # note`, or a tab before the `#`) still slipped through: the key was set to `# note`. That line now stops the server from starting, naming the line and the key, like the other ambiguous lines. The message no longer shows a key name that is not a valid name, in case the line was a pasted secret. **Action:** if the server refuses to start after the update, move the comment to its own line above the setting.
