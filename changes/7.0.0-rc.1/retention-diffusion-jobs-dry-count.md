---
title: The retention dry run now counts the finished publication jobs it would delete.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
---
For the finished publication jobs, the retention dry run reported no candidates although the real run would delete some. It now counts them with the same rule the real run deletes by.
