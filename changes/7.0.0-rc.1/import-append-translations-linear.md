---
title: Re-importing a field with thousands of translated values no longer blocks the server.
type: fixed
audience: user
date: 2026-12-22
---
Adding a CSV cell with several languages to a field that already held thousands of values compared every new value with every stored one, and could hold up every other user for minutes. The same happened with links that carry a label. Each value is now looked up directly.
