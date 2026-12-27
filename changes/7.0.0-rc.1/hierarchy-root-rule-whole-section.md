---
title: A hierarchy repair run by a user with partial access no longer links or creates a root from what that user happens to see.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-hierarchy-foreign-target-read-judged
---
When a hierarchy's root term is not set, the repair picks it: the only record without a parent, or a
new one when the section is empty. For a user who sees only part of the section, that choice was made
over the part they see, so a stray record could be linked as the root for everyone, or a second root
created beside one they could not see. The choice is now always made over the whole section. When it
cannot be acted on for that user, the repair says that an administrator must link the root, and
changes nothing.
