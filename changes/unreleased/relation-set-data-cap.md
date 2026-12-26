---
title: A relation set_data can no longer grow a capped component through variants of a stored link
type: fixed
audience: developer
date: 2026-12-13
wc: WC-2026-12-13-relation-link-identity
---
A `set_data` on a relation component wrote back, without any check, every locator that
pointed at an already-linked record — even one with another `tag_id`, another `type`, or a
frame for another main item. Such a save could push a field past its `data_limit`. Only a
locator equal to a stored link is now written back unchecked; any other is judged as a new
link and refused with `relation.insert_refused` when it exceeds the limit, wherever it
stands in the list.
