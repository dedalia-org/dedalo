---
title: The breadcrumb of a term stops at a record outside the user's projects.
type: security
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-ddinfo-reader-scope
---
The chain of ancestors shown beside a thesaurus term now stops at the first one outside the user's projects or record
list. A chain that was cut does not end with the name of the hierarchy, because it would look complete. Users who pick
terms without permission on the thesaurus still see the names of the ancestors, so they can tell terms with the same
name apart. If a hierarchy is kept outside the thesaurus tables, its ancestors are shown only to users with permission
on it. Administrators see the whole chain, as before. Long lists with breadcrumbs also load faster: each ancestor is
read once.
