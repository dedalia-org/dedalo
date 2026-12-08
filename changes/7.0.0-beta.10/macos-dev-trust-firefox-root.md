---
title: A macOS developer install no longer stops when Firefox's profile folder is protected
type: fixed
audience: admin
date: 2026-12-04
---
The developer route's trust step reads Firefox's own certificate store, and on macOS the system can refuse access to `~/Library/Application Support/Firefox/Profiles`. The install stopped there with `EPERM`. A folder this process cannot read is now treated as "no profile here": Firefox's store is simply left unchanged (its trust note is unchanged too) and the install goes on.
