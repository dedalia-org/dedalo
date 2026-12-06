---
title: Removing a dataframe value can no longer empty records of projects you cannot see, and a photo identification is not sent twice.
type: security
audience: user
date: 2026-12-06
wc: WC-2026-12-06-frame-target-scope-and-bounded-caches
---
When a dataframe value is removed with a policy that also empties its linked record, Dédalo
checked only that you may edit that section. It now also checks that you may reach the linked
record itself; if you may not, nothing is removed. A link to a record that no longer exists is
still removed as before.

Asking the vision model for identification proposals could take longer than the usual wait, so
the request was sent again, and the photograph went to the model twice. The tool now waits for
the first answer, and the server never runs the same request twice.

The server also no longer keeps a growing memory entry for every made-up section name a
request mentions.
