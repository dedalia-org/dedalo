---
title: An API call to delete records that puts the delete mode in the wrong place is now refused.
type: changed
audience: developer
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-delete-mode-on-source-only
---
`delete_mode` belongs in `source`. Sent in `options`, it was ignored: a script asking to remove the records (`delete_record`) emptied them, kept them in the list and was told all went well. Such a call is now refused with `request.invalid_options`, and nothing is deleted. The Dédalo client always sent it in the right place.
