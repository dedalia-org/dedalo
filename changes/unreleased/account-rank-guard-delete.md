---
title: A user manager can no longer delete a global administrator’s account.
type: security
audience: admin
date: 2026-12-22
breaking: false
wc: WC-2026-12-22-account-rank-guard-delete
---
A user who manages accounts without being a global administrator could delete, or empty,
the account of a global administrator or a developer who shared a project with them. Such a
request is now refused, and nothing it named is deleted. A global administrator still can.
