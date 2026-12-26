---
title: A MEDIA_HTACCESS_ADDONS set that ends in a condition is refused.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc:
---
A `RewriteCond` line applies to the next `RewriteRule`. When it was the last of the extra lines, that next rule
was the one with which Dédalo closes the media folder, so Apache could serve every file to anybody. A condition
must now be followed by a rule of your own; otherwise the whole set is not applied and the server log says so.
The rules Dédalo writes change with this version: refresh the copy the web server reads, as after every change of
the media rules.
