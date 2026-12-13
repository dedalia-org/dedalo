---
title: A list request can no longer make every row carry a field's full option list.
type: security
audience: developer
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-client-column-mode
---
A hand-built list request could ask for a column in edit mode, so that each row carried the
column's complete list of options; a large list could then exhaust the server's memory. A column
of a section read now keeps only the request's own mode, the list mode, or a mode the section's
own configuration gives it. The same rule holds at every level: a field shown inside a
linked record is shown in list form unless a configuration above it asks for another mode. The history (Time Machine) list now shows every field in list form too, and an edit request
for one record can no longer be made to return many.
