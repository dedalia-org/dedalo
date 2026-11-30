---
title: The retention scheduler documentation now says what it deletes at default settings.
type: fixed
audience: admin
date: 2026-11-30
---
It said that with every window at its default the scheduler had nothing to do. In fact, at default settings it deletes error reports after 90 days or beyond 100000 rows, finished publication jobs after 7 days, and expired sessions, login records and password resets after a day. See [Configuration](./administration/configuration/config.md).
