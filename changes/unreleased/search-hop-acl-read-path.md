---
title: Searching through a related field now needs the same permission as seeing it.
type: security
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-08-28-search-path-acl-every-hop, WC-2026-09-30-search-root-step-acl, WC-2026-10-01-search-hop-configured-targets
---
A search filter or sort on a field of a thesaurus, the languages list, the tools register or the
notes now needs the same permission as seeing that field: a permission on the field itself, or the
field being shown through a related field (a portal) you are allowed to see. Before, any user could
filter on any field of those sections, even fields Dédalo never showed them, and learn their content
from which records the search returned. A search on a field you cannot see now finds nothing, and
the answer says that it was narrowed. In the other direction, you can now search by any field a
portal shows you, even in a related section you have no permission on.
In the thesaurus, a search by term keeps working for anyone who can see the terms in the tree.
