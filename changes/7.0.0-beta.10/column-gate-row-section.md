---
title: "A list column a request asks for is checked against the records it is read from."
type: security
audience: developer
date: 2026-12-05
breaking: false
wc: WC-2026-12-05-column-gate-row-section
---
A section read may send its own list of columns. Each column used to be checked only against
the section the request named for it, but its value comes from each listed record. A request
could name a section every user can read and so read a field the user has no permission on.
Now a column is also checked against the section of the records it is read from, and a nested
column against the sections its parent field points at. A column that fails is left out of the
response. The application client is not affected.
