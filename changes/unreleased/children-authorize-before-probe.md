---
title: Adding children to a thesaurus term no longer reveals records the user cannot see.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-children-authorize-before-probe
---
When a children field was saved, each named child was looked up before checking whether the user
could edit it. A missing record was skipped silently, an ancestor was refused as a loop, and only
then were permissions checked. Those three different answers told a user whether a record they had
no access to existed. Permissions are now checked first, so such a user gets the same refusal
whatever the record.
