---
title: Built-in grants that every user holds on a few system sections no longer reach fields of other sections.
type: security
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-rule-grant-containment
---
Every user can read the tools register and the public value lists and keep their own editing preset without a profile grant. A request that named one of those sections together with a field of an unrelated section was judged at that built-in level, so a crafted request could read values of records the user's profile does not grant. The built-in grant now covers only the section's own fields and its standard record information; anything else needs a real profile grant. Normal use of the application is unchanged. See [security](./core/system/security.md).
