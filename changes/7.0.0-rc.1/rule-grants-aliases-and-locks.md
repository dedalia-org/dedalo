---
title: Built-in grants no longer reach other sections through alias fields, and a public search preset can no longer be locked by someone else.
type: security
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-rule-grant-containment, WC-2026-12-13-search-preset-ownership, WC-2026-10-22-filter-project-pick-membership
---
The built-in grants on a few system sections (the tools register, the editing preset, the public value lists) cover only the section's own fields. An alias field that shows a field of another section is now judged on both sides, so it can no longer carry that grant across. Opening a public search preset someone else made no longer lets you lock it for editing against its owner. A project assignment can be added only as a project of the user's own, even when another field of the record already held it. Normal use is unchanged. See [security](./core/system/security.md).
