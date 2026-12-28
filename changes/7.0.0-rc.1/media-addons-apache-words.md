---
title: MEDIA_HTACCESS_ADDONS lines are now read the way Apache reads them.
type: security
audience: admin
date: 2026-12-16
wc: WC-2026-12-11-media-served-tree-allowlist
---
The extra Apache lines an installation may add to its media rules (`MEDIA_HTACCESS_ADDONS`)
are checked against a closed list of allowed shapes, by Dédalo and again by the root copy
script. Some spellings that Apache reads differently could slip past that check: a line
ending in a backslash (Apache joins it with the next line), a value in single quotes, or a
`Header` value with `expr=` in capitals or another `%` code. These lines are now refused,
and the whole set is not applied, as with any other line outside the list. A `Header` value
may still echo a `DEDALO_` variable, as in the documented CORS example. If your installation
uses such a line, the server log names it; rewrite it with double quotes on one line.
