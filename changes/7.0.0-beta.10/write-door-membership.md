---
title: Every write now checks that the field belongs to the record's section.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-write-door-membership
---
Saving a field already refused one that does not belong to the record's section. Other ways of
writing, such as media actions, tools and assistant writes, only checked the user's permissions.
A request naming a field of another section, or something that is not a field at all, could
therefore be accepted on any record the user could edit. The shared permission check that every
write passes now asks the same question and refuses such a request with nothing written. A user
without permission still gets the permission refusal first, so the answer never reveals how the
ontology is built. In the propagate tool, a refused row now says why it was refused.
Time Machine restores keep their own, finer rule: removing or shrinking a value stored under such
a field is still allowed (it cures the record), and a field reached through an alias is restored.
