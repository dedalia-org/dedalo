---
title: The installer's mail test ends when the mail server stops answering.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
A server that accepted the connection and then said nothing kept the test waiting for up to ten minutes. Each wait now has the same short limit as the connection.
