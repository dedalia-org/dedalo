---
title: A locked users table no longer makes the health check time out.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
Once a minute the health check counts the accounts that still hold a version 6 password. If a
maintenance command held the users table, the answer waited for it, up to a minute, and a
container watchdog could restart a server that was working. The check now waits two seconds at
most and then answers with the last known number.
