---
title: A search with two conditions behind the same relation applies the access rules of both.
type: security
audience: user
date: 2026-12-22
---
When two conditions, or two sort columns, went through the same related record, only the access rules of the first one were applied to it. A user could learn from the results whether a field they may not read matched. Each condition and each sort column now applies its own rules, whatever their order.
