---
title: Very long formatted texts are saved and shown without holding the server.
type: security
audience: admin
date: 2026-12-22
breaking: false
---
A formatted text with many thousands of unclosed or unmatched tags could keep the server
busy for minutes, for every user, when it was saved or listed. The time now grows only with
the length of the text. What is stored and shown is the same.
