---
title: The breadcrumb of a term shows only the ancestors the user may read.
type: security
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-ddinfo-reader-scope
---
The chain of ancestors shown beside a thesaurus term stops at the first one the user has no permission on. It is empty
when the user has no permission on the thesaurus itself. A chain that was cut no longer ends with the name of the
hierarchy, which made it look complete. Administrators see the whole chain, as before. Long lists with breadcrumbs also
load faster: each ancestor is read once.
