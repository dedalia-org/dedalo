---
title: A tree node no longer shows the name of a record the reader may not see.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
A node named through a portal checks that the reader may see the target. A target stored with a padded
number, such as `05`, skipped the check and was then read as record 5. In a section of the installation such
an id names no record: the node shows no name. The ids of external services keep their zeros and work as before.
