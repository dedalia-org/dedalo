---
title: The ontology update works in a folder whose name has a space or an accent.
type: fixed
audience: admin
date: 2026-12-23
---
The export accepted such a folder but the import refused it halfway, and then reported a database that had to be restored by hand. Both now follow one rule. A folder with a quote, a backslash, `$` or a backtick in its name is refused before anything is written, and the message says which character.
