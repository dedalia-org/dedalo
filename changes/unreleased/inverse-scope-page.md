---
title: Children lists check access only for the page shown, and never sort hidden children by their content.
type: security
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-inverse-scope-page
---
A children field checked the user's access to every child of a term each time it was shown, which
was slow on terms with many children; it now checks only the children on the page shown. When a
children list was sorted by a column, children the user may not open were placed by their hidden
values, which revealed something of those values; they are now listed after the others, in their
stored order.
