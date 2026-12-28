---
title: An archive restore no longer rewrites the activity log or ontology records, and no longer lets a restored record take another record's image file name.
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-archive-structural-tables
---
`bun scripts/archive.ts restore` treats an archive received from elsewhere as untrusted, but it
only kept the Users and Profiles sections out unless named. An archive could still overwrite
entries of the Activity log (with the overwrite option its own message suggests), or write the
ontology's own records, which a later ontology update would have turned into live definitions.
Both are now refused whatever the options, and so is any section that stores into those tables
(a virtual section of Users, for instance, counts as Users). A restored record whose image takes
its file name from another field also passes the same name checks as a save: a name another
record uses is refused, and nothing is written. See [exporting data](./using/exporting_data.md).

Wire contract: `WC-2026-12-13-archive-structural-tables`.
