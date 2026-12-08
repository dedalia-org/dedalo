---
title: Moving a thesaurus term now requires edit permission where it lands, and a parent that exists.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-update-parent-authz
---
Moving a term to another parent in the thesaurus tree checked edit permission
only on the moved term's thesaurus. A user could therefore move a term outside
their projects, move a term into a thesaurus they can only read, or attach it to
a parent that does not exist, after which the term disappeared from the tree.

Now edit permission is also required on the thesaurus of the new parent, the
moved term must be inside the user's projects, and the new parent must exist.
Otherwise nothing is moved and the request is refused. Users who already edit
the thesauri they move terms between see no change.
