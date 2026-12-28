---
title: The configuration migration no longer accepts an empty value for a setting the engine needs to start.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A database host, database name, user or language list that was empty in v6 was written to the v7 configuration and reported as done, and the engine then refused to start. The migration now leaves the setting out, names it, and asks you to set it by hand first.
