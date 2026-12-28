---
title: A timeout longer than about 24 days stops the server at start.
type: fixed
audience: admin
date: 2026-12-24
breaking: true
---
A timer cannot wait longer than 2147483647 milliseconds: a longer timeout ended at once, so a value meant as "no limit" cancelled every request, job or conversion it governed. The server now refuses such a value at start, naming the key and the largest value it takes. It applies to every timeout key of the [settings reference](./administration/configuration/config.md).

**Action needed** if you set one of these keys to a larger value: write a value under the limit before you update, or the server does not start.
