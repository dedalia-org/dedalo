---
title: Searches with many conditions through the same link field no longer repeat the same preparation for each one.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
For a user whose profile does not open the linked section directly, every condition through a link field rebuilt that field's whole configuration. It is now built once per search and counted in the request's work budget, so a very large search is refused early instead of holding the server. The same holds for a search that repeats sections or links many times: repeats are read once, and the rest is counted.
