---
title: Terms kept from a deleted hierarchy can no longer be taken over by re-creating it.
type: security
audience: admin
date: 2026-12-24
wc: WC-2026-11-10-hierarchy-rebuild-ownership
---
Deleting a hierarchy keeps its terms. A user who could edit hierarchy records but had no access to those terms could create the hierarchy again and get write access to them. Now this needs a global administrator, or a user who may already edit those terms and models. Activating a hierarchy with a new TLD works as before. See [the hierarchy tool](./using/tools/using_hierarchy.md#options).
